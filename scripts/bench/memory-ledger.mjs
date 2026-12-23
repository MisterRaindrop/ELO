import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const roles = ["main", "renderer", "gpu", "network", "knowledge-worker", "daemon", "other-helper"];
const electronShellRoles = ["main", "renderer", "gpu", "network", "other-helper"];
const coreServiceRoles = ["daemon", "knowledge-worker"];
const nativeSource = "proc_pid_rusage";
const counters = ["Compressions", "Decompressions", "Pageins", "Pageouts", "Swapins", "Swapouts"];
const nodeHost = /^(?:\/(?:[^/\n]*[^/\s]\/)*?)?node(?:js)?(?=\s|$)/;
const daemonHost = /^(?:\/(?:[^/\n]*[^/\s]\/)*?)?(?:ELO|Moshi Hub) Daemon Helper(?=\s|$)/;
const uplinkHost = /^(?:\/(?:[^/\n]*[^/\s]\/)*?)?elo-uplink(?:\.exe)?\s+(daemon|proxy)(?=\s|$)/;

async function command(file, args, options = {}) {
  const { stdout } = await exec(file, args, {
    env: { ...process.env, LC_ALL: "C" }, timeout: 15_000, maxBuffer: 16 * 1024 ** 2, ...options,
  });
  return stdout;
}

export function parseFootprint(text) {
  // vmmap prints the current and the peak separately. footprint may print bytes
  // explicitly or use binary-scaled K/M/G/T with an optional B or iB.
  function field(label) {
    const match = text.match(new RegExp(
      `^[\\t ]*(?:${label})[\\t ]*:[\\t ]*([\\d,]+(?:\\.\\d+)?)[\\t ]*(bytes?|[kmgt]?(?:i?B)?)(?=\\s|$)`,
      "im",
    ));
    if (!match) return null;
    const magnitude = { k: 1, m: 2, g: 3, t: 4 }[match[2].toLowerCase()[0]] ?? 0;
    const bytes = Math.round(Number(match[1].replaceAll(",", "")) * 1024 ** magnitude);
    return Number.isSafeInteger(bytes) ? bytes : null;
  }
  return {
    physicalFootprintBytes: field("Physical footprint(?: size)?|phys_footprint") ?? field("(?:Summary )?Footprint"),
    lifetimePeakFootprintBytes: field("Physical footprint(?: \\(peak\\)| peak(?: size)?)|phys_footprint_peak"),
  };
}

export function parseProcessList(text) {
  return text.split("\n").flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/);
    if (!match) return [];
    const [, pid, ppid, rssKib, startedAt, args] = match;
    return [{ pid: Number(pid), ppid: Number(ppid), startedAt, command: args, rssBytes: Number(rssKib) * 1024 }];
  });
}

function daemonInfo(args) {
  const node = /(?:^|[ /])(?:out\/daemon\/daemon-entry|daemon-entry|moshi-daemon-entry)\.[cm]?js(?=\s|$)/.test(args);
  const rust = uplinkHost.test(args) ||
    /^(?:\/(?:[^/\n]*[^/\s]\/)*?)?(?:moshi-daemon(?:\.exe)?\s+daemon|elo-core(?:\.exe)?)(?=\s|$)/.test(args);
  if (!node && !rust) return null;
  const version = args.match(/(?:^|\s)--daemon-version(?:=|\s+)([\w.+-]+)(?=\s|$)/)?.[1] ?? null;
  return { engine: rust ? "rust" : "node", version };
}

export function classifyProcess(args) {
  const daemon = daemonInfo(args);
  if (daemon) return { role: "daemon", engine: daemon.engine, version: daemon.version };
  if (/(?:^|\s)--type=renderer(?:\s|$)/.test(args)) return { role: "renderer" };
  if (/(?:^|\s)--type=gpu-process(?:\s|$)/.test(args)) return { role: "gpu" };
  if (/(?:^|\s)--utility-sub-type=network\.mojom\.NetworkService(?:\s|$)/.test(args)) return { role: "network" };
  if (/(?:\/plugins\/knowledge\/[^\n]*?\.[cm]?js|(?:^|[ /])knowledge-worker\.[cm]?js)(?:\s|$)/.test(args)) {
    return { role: "knowledge-worker" };
  }
  return { role: "other-helper" };
}

function isExternalHelper(args, { role, engine }) {
  if (role !== "daemon" && role !== "knowledge-worker") return false;
  if (role === "daemon" && engine === "rust") return true;
  const host = args.match(nodeHost) ?? (role === "daemon" ? args.match(daemonHost) : null);
  if (!host) return false;
  const entry = args.slice(host[0].length).trimStart().replace(/^(?:--[\w-]+(?:=\S+)?\s+)+/, "");
  if (role === "daemon") {
    return /^(?:\/(?:[^/\n]*[^/\s]\/)*?)?(?:moshi-)?daemon-entry\.[cm]?js(?=\s|$)/.test(entry);
  }
  return /^(?:\/(?:[^/\n]*[^/\s]\/)*?)?knowledge-worker\.[cm]?js(?=\s|$)/.test(entry);
}

export function findMoshiProcesses(processes, { executable, runtimeDir, mainPid }) {
  const mains = processes.filter(({ pid, command: args }) => {
    if (mainPid !== undefined && mainPid !== pid) return false;
    if (args !== executable && !args.startsWith(executable + " ")) return false;
    const suffix = args.slice(executable.length).trimStart();
    // Direct Node-mode workers use the same executable and have a script argument.
    return classifyProcess(args).role === "other-helper" &&
      (!suffix || (suffix.startsWith("--") && !/\.[cm]?js(?:\s|$)/.test(suffix)));
  });
  if (mains.length !== 1) {
    throw new Error(`Expected one running main process for ${executable}, found ${mains.length}. Use --main-pid when multiple instances are running.`);
  }
  const main = mains[0];
  const contents = dirname(dirname(executable)) + sep;
  const bundled = ({ command }) => command.startsWith(contents);
  const children = new Map();
  const scoped = new Map([[main.pid, { ...main, role: "main" }]]);
  const unrecognizedRuntimeProcesses = [];
  const targetRuntimeDir = runtimeDir && resolve(runtimeDir);
  for (const process of processes) {
    const siblings = children.get(process.ppid) ?? [];
    siblings.push(process);
    children.set(process.ppid, siblings);
    if (!targetRuntimeDir) continue;
    const processRuntimeDir = process.command.match(/(?:^|\s)--runtime-dir(?:=|\s+)(.+?)(?=\s+--|$)/)?.[1];
    if (!processRuntimeDir || resolve(processRuntimeDir) !== targetRuntimeDir) continue;
    const classification = classifyProcess(process.command);
    if (!bundled(process) && !isExternalHelper(process.command, classification)) {
      unrecognizedRuntimeProcesses.push(process);
    } else if (classification.role === "daemon") {
      scoped.set(process.pid, { ...process, ...classification });
    }
  }
  for (const parent of scoped.values()) {
    for (const child of children.get(parent.pid) ?? []) {
      if (scoped.has(child.pid)) continue;
      const classification = classifyProcess(child.command);
      // OpenSSH launches the bundled proxy as a ProxyCommand below a workload.
      const bundledProxy = bundled(child) && uplinkHost.exec(child.command)?.[1] === "proxy";
      const product = bundledProxy ||
        (parent.role !== "workload" && (bundled(child) || isExternalHelper(child.command, classification)));
      scoped.set(child.pid, { ...child, ...(product ? classification : { role: "workload" }) });
    }
  }
  const ordered = [...scoped.values()].sort((a, b) => a.pid - b.pid);
  return {
    processes: ordered.filter(({ role }) => role !== "workload"),
    workloadProcesses: ordered.filter(({ role }) => role === "workload"),
    unrecognizedRuntimeProcesses: unrecognizedRuntimeProcesses.sort((a, b) => a.pid - b.pid),
  };
}

export function parseVmStat(output) {
  const pageSize = Number(output.match(/page size of (\d+) bytes/)?.[1]);
  const pages = Object.fromEntries(counters.map((key) => [key, Number(output.match(new RegExp(`^${key}:\\s*(\\d+)\\.`, "m"))?.[1])]));
  if (!pageSize || !Object.values(pages).every(Number.isSafeInteger)) return null;
  return { pageSize, pages };
}

function vmStatDelta(before, after) {
  if (!before || !after || before.pageSize !== after.pageSize) return null;
  const pages = Object.fromEntries(counters.map((key) => [key, after.pages[key] - before.pages[key]]));
  return Object.values(pages).some((value) => value < 0) ? null : { pageSize: before.pageSize, pages };
}

export async function readProcesses() {
  const listing = await command("/bin/ps", ["-Aww", "-o", "pid=,ppid=,rss=,lstart=,command="])
    .catch(() => { throw new Error("Cannot read macOS process list (ps). Run from a benchmark session with access to ELO processes."); });
  return parseProcessList(listing);
}

async function nativeProbe(directory) {
  const binary = join(directory, "memory-probe");
  try {
    await command("/usr/bin/cc", ["-O2", fileURLToPath(new URL("macos-memory.c", import.meta.url)), "-o", binary], { timeout: 30_000 });
    return binary;
  } catch {
    return null;
  }
}

async function footprints(processes, binary) {
  const values = new Map();
  if (binary) {
    const stdout = await command(binary, processes.map(({ pid }) => String(pid))).catch(() => "");
    const measuredAtIso = new Date().toISOString();
    for (const line of stdout.trim().split("\n")) {
      if (!/^\d+ \d+ \d+ \d+$/.test(line)) continue;
      const [pid, physicalFootprintBytes, rssBytes, lifetimePeakFootprintBytes] = line.split(" ").map(Number);
      values.set(pid, { physicalFootprintBytes, rssBytes, lifetimePeakFootprintBytes, measuredAtIso, source: nativeSource });
    }
  }
  for (const { pid, rssBytes } of processes) {
    if (values.has(pid)) continue;
    for (const [file, args, source] of [
      ["/usr/bin/footprint", ["--noCategories", "--format", "bytes", "-p", String(pid)], "footprint"],
      ["/usr/bin/vmmap", ["-summary", String(pid)], "vmmap-summary"],
    ]) {
      const parsed = parseFootprint(await command(file, args).catch(() => ""));
      if (parsed.physicalFootprintBytes === null) continue;
      values.set(pid, { ...parsed, rssBytes, source, measuredAtIso: new Date().toISOString() });
      break;
    }
  }
  return values;
}

function totalsFor(records, stable) {
  const total = (key) => stable && records.every((row) => Number.isFinite(row[key]))
    ? records.reduce((sum, row) => sum + row[key], 0) : null;
  return {
    processCount: records.length,
    physicalFootprintBytes: total("physicalFootprintBytes"),
    rssBytes: total("rssBytes"),
  };
}

export function buildMemorySample(tree, after, measurements) {
  const identity = ({ pid, startedAt, role }) => `${pid}:${startedAt}:${role}`;
  const afterIdentities = new Set(after.processes.map(identity));
  const stable = after.processes.length === tree.processes.length && tree.processes.every((row) => afterIdentities.has(identity(row)));
  const processes = tree.processes.map(({ pid, ppid, startedAt, role, version, engine, rssBytes }) => {
    const retained = afterIdentities.has(identity({ pid, startedAt, role }));
    const measurement = retained ? measurements.get(pid) : null;
    return {
      pid, ppid, startedAt, role, ...(role === "daemon" ? { version, engine } : {}),
      physicalFootprintBytes: null, lifetimePeakFootprintBytes: null,
      rssBytes: retained ? rssBytes : null, source: null, measuredAtIso: null,
      ...measurement,
    };
  });
  const processSummary = ({ pid, ppid, startedAt, rssBytes }) => ({ pid, ppid, startedAt, rssBytes });
  return {
    processSetStable: stable, processes,
    workloadProcesses: tree.workloadProcesses.map(processSummary),
    unrecognizedRuntimeProcesses: (tree.unrecognizedRuntimeProcesses ?? []).map(processSummary),
    totals: totalsFor(processes, stable),
    byRole: Object.fromEntries(roles.map((role) => [role, totalsFor(processes.filter((row) => row.role === role), stable)])),
  };
}

async function captureSample(options, binary, tree) {
  const startedAtIso = new Date().toISOString();
  const measurements = await footprints(tree.processes, binary);
  const after = findMoshiProcesses(await readProcesses(), options);
  return { startedAtIso, finishedAtIso: new Date().toISOString(), ...buildMemorySample(tree, after, measurements) };
}

export function buildMemoryLedger(idle = null, active = null) {
  const peakByProcess = new Map();
  for (const [phase, capture] of Object.entries({ idle, active })) {
    for (const sample of capture?.samples ?? []) {
      for (const row of sample.processes) {
        const key = `${phase}:${row.pid}:${row.startedAt}`;
        const peak = peakByProcess.get(key) ?? {
          phase, pid: row.pid, startedAt: row.startedAt, role: row.role,
          observedFootprint: null, observedRss: null, lifetimeFootprint: null,
        };
        for (const [label, field] of [
          ["observedFootprint", "physicalFootprintBytes"], ["observedRss", "rssBytes"], ["lifetimeFootprint", "lifetimePeakFootprintBytes"],
        ]) {
          if (!Number.isFinite(row[field]) || row[field] <= (peak[label]?.bytes ?? -1)) continue;
          peak[label] = { bytes: row[field], sampledAtIso: row.measuredAtIso ?? sample.startedAtIso, source: row.source ?? "ps" };
        }
        peakByProcess.set(key, peak);
      }
    }
  }
  return { idle, active, singleProcessPeak: [...peakByProcess.values()] };
}

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function sumGroupMetric(sample, roleList, metric) {
  let total = 0;
  for (const role of roleList) {
    const value = sample?.byRole?.[role]?.[metric];
    if (!Number.isFinite(value)) return null;
    total += value;
  }
  return total;
}

function sharePct(part, total) {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return null;
  return Number(((part / total) * 100).toFixed(2));
}

/**
 * Summarizes Electron shell roles vs core sidecar services (daemon / knowledge-worker)
 * across captured memory phases for ELO v0.20.0 shell-baseline comparisons.
 */
export function summarizeShellMemoryBreakdown(memoryLedger) {
  const metrics = ["physicalFootprintBytes", "rssBytes"];
  const summarizeGroup = (samples, groupRoles) => {
    const summary = {
      roles: [...groupRoles],
      ...Object.fromEntries(metrics.map((metric) => [
        metric,
        median(samples.map((sample) => sumGroupMetric(sample, groupRoles, metric))),
      ])),
      byRole: Object.fromEntries(groupRoles.map((role) => [
        role,
        Object.fromEntries(metrics.map((metric) => [
          metric,
          median(samples.map((sample) => sample?.byRole?.[role]?.[metric])),
        ])),
      ])),
    };
    return summary;
  };

  return Object.fromEntries(["idle", "active"].map((phase) => {
    const samples = memoryLedger?.[phase]?.samples ?? [];
    if (samples.length === 0) return [phase, null];
    const productTotal = Object.fromEntries(metrics.map((metric) => [
      metric,
      median(samples.map((sample) => sample?.totals?.[metric])),
    ]));
    const electronShell = summarizeGroup(samples, electronShellRoles);
    const coreServices = summarizeGroup(samples, coreServiceRoles);
    return [phase, {
      sampleCount: samples.length,
      productTotal,
      electronShell,
      coreServices,
      electronShellSharePct: Object.fromEntries(metrics.map((metric) => [
        metric,
        sharePct(electronShell[metric], productTotal[metric]),
      ])),
    }];
  }));
}

export async function collectMemoryPhase(options) {
  if (process.platform !== "darwin") throw new Error("Live memory collection requires macOS");
  const { phase, sampleCount = 1, intervalMs = 1000 } = options;
  const firstTree = findMoshiProcesses(await readProcesses(), options);
  const main = firstTree.processes.find(({ role }) => role === "main");
  const uptimeMs = Date.now() - Date.parse(main.startedAt);
  if (phase === "idle" && !(uptimeMs >= 120_000)) throw new Error("Idle requires at least 120 seconds since ELO started");
  const directory = await mkdtemp(join(tmpdir(), "moshi-memory-"));
  try {
    const binary = await nativeProbe(directory);
    const readVmStat = async () => parseVmStat(await command("/usr/bin/vm_stat", []).catch(() => ""));
    const before = await readVmStat();
    const samples = [];
    const started = performance.now();
    for (let i = 0; i < sampleCount; i++) {
      const tree = findMoshiProcesses(await readProcesses(), { ...options, mainPid: main.pid });
      if (!tree.processes.some(({ pid, startedAt }) => pid === main.pid && startedAt === main.startedAt)) {
        throw new Error("ELO restarted during memory sampling");
      }
      samples.push(await captureSample({ ...options, mainPid: main.pid }, binary, tree));
      const wait = (i + 1) * intervalMs - (performance.now() - started);
      if (i < sampleCount - 1 && wait > 0) await delay(wait);
    }
    return { sampleCount, intervalMs, mainPid: main.pid, mainUptimeMsAtStart: uptimeMs, samples, vmStatDelta: vmStatDelta(before, await readVmStat()) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
