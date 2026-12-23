import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { compareBaselines, parseCli } from "./collect-baseline.mjs";
import {
  buildMemoryLedger, buildMemorySample, classifyProcess, findMoshiProcesses, parseFootprint, parseProcessList,
  parseVmStat, summarizeShellMemoryBreakdown,
} from "./memory-ledger.mjs";
import { collectPackageLedger, hashAsar, readAsarAppVersion, resolveAppLayout } from "./package-ledger.mjs";
import { parseTrace120Hz } from "./trace-120hz.mjs";

const temporary = [];
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function createAsar(path, entries) {
  const files = {};
  const packed = [];
  let offset = 0;
  for (const [relative, contents, unpacked] of entries) {
    const parts = relative.split("/");
    const name = parts.pop();
    const directory = parts.reduce((tree, part) => (tree[part] ??= { files: {} }).files, files);
    const data = typeof contents === "number" ? Buffer.alloc(contents) : Buffer.from(contents);
    if (unpacked) {
      directory[name] = { size: data.length, unpacked: true };
      const destination = join(path + ".unpacked", relative);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, data);
    } else {
      directory[name] = { size: data.length, offset: String(offset) };
      packed.push(data);
      offset += data.length;
    }
  }
  const json = Buffer.from(JSON.stringify({ files }));
  const indexBytes = 8 + Math.ceil(json.length / 4) * 4;
  const prefixAndIndex = Buffer.alloc(8 + indexBytes);
  prefixAndIndex.writeUInt32LE(4, 0);
  prefixAndIndex.writeUInt32LE(indexBytes, 4);
  prefixAndIndex.writeUInt32LE(indexBytes - 4, 8);
  prefixAndIndex.writeUInt32LE(json.length, 12);
  json.copy(prefixAndIndex, 16);
  writeFileSync(path, Buffer.concat([prefixAndIndex, ...packed]));
  return { indexBytes, packedBytes: offset };
}

function appFixture(extraEntries = []) {
  const root = mkdtempSync(join(tmpdir(), "wp00-test-"));
  temporary.push(root);
  const app = join(root, "mac-arm64", "Moshi Hub.app");
  const resources = join(app, "Contents", "Resources");
  const asar = join(resources, "app.asar");
  mkdirSync(resources, { recursive: true });
  const { indexBytes, packedBytes } = createAsar(asar, [
    ["package.json", '{"version":"0.12.6"}'],
    ["out/renderer/index.html", 4],
    ["out/main/index.js", 7],
    ["out/.remote-daemon-stage/prepared", 5],
    ["node_modules/abc/node_modules/def/index.js", 3],
    ["node_modules/@anthropic-ai/claude-agent-sdk/index.js", 2],
    ["node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64/claude", 31, true],
    ["node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude", 42],
    ["out/main/moshi-cli.js", 9, true],
    ...Array.from({ length: 25 }, (_, i) => [`node_modules/pkg-${i}/index.js`, i + 1]),
    ...extraEntries,
  ]);
  for (const [relative, bytes] of [
    ["Resources/remote-daemon/a.tar", 10], ["Resources/local-voice/bin", 20],
    ["Resources/qwen-runtime/uv", 30], ["Frameworks/Electron Framework", 40],
    ["Resources/app.asar.unpacked/out/.remote-daemon-leftover/file", 41],
  ]) {
    const file = join(app, "Contents", relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.alloc(bytes));
  }
  if (process.platform !== "win32") symlinkSync("app.asar", join(resources, "duplicate-link"));
  const dmg = join(root, "Moshi.dmg");
  const zip = join(root, "Moshi.zip");
  writeFileSync(dmg, Buffer.alloc(50));
  writeFileSync(zip, Buffer.alloc(60));
  return { root, app, resources, asar, indexBytes, packedBytes, dmg, zip };
}

describe("package ledger", () => {
  it("balances the physical bundle and ASAR separately from indexed unpacked bytes", async () => {
    const { root, app, asar, indexBytes, packedBytes, dmg, zip } = appFixture();
    const layout = resolveAppLayout(root);
    const report = collectPackageLedger(layout, [dmg, zip, zip]);
    const expectedAsar = 8 + indexBytes + packedBytes;
    const expectedBundle = expectedAsar + 31 + 9 + 41 + 10 + 20 + 30 + 40;
    expect(layout.bundle).toBe(realpathSync.native(app));
    expect(report.app).toEqual({ bytes: expectedBundle, mib: expectedBundle / 1024 ** 2 });
    expect(report.asar.total.bytes).toBe(expectedAsar);
    expect(report.asar.indexHeader.bytes).toBe(indexBytes);
    expect(report.asar.sizePrefix.bytes).toBe(8);
    expect(report.asar.packedPayload.bytes).toBe(packedBytes);
    expect(report.asar.indexedFiles.bytes).toBe(packedBytes + 40);
    expect(report.asar.unaccountedPayload.bytes).toBe(0);
    expect(report.asar.byTopLevel["out/renderer"].bytes).toBe(4);
    expect(report.asar.byTopLevel["out/main"].bytes).toBe(7);
    expect(report.asar.byTopLevel.node_modules.bytes).toBe(372);
    expect(report.asar.topNodeModules).toHaveLength(20);
    expect(report.asar.topNodeModules.slice(0, 2).map(({ name, bytes }) => [name, bytes]))
      .toEqual([["@anthropic-ai/claude-agent-sdk-darwin-arm64", 42], ["pkg-24", 25]]);
    expect(report.asarUnpacked.total.bytes).toBe(81);
    expect(report.asar.declaredUnpacked.total.bytes).toBe(40);
    expect(report.asarUnpacked.byTopLevel["out/main"].bytes).toBe(9);
    expect(report.asarUnpacked.topNodeModules[0].bytes).toBe(31);
    expect(Object.fromEntries(Object.entries(report.resources).map(([key, value]) => [key, value.bytes])))
      .toEqual({ "remote-daemon": 10, "local-voice": 20, "qwen-runtime": 30 });
    expect(report.frameworks.bytes).toBe(40);
    expect(report.archives.map(({ type, bytes }) => [type, bytes])).toEqual([["dmg", 50], ["zip", 60]]);
    expect(report.residues).toEqual({
      staging: ["app.asar.unpacked:out/.remote-daemon-leftover", "app.asar:out/.remote-daemon-stage"],
      claudePlatformPackages: [
        "app.asar.unpacked:node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64",
        "app.asar:node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64",
        "app.asar:node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64",
      ],
    });
    expect(readAsarAppVersion(asar)).toBe("0.12.6");
    expect(await hashAsar(asar)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("only detects scoped Claude package directories and deduplicates hard links within each directory ledger", () => {
    const { app, resources } = appFixture([
      ["node_modules/@anthropic-ai/claude-agent-sdk-a-file", 1, true],
      ["node_modules/@other/claude-agent-sdk-other/index.js", 1],
      ["out/main/claude-agent-sdk-helper/index.js", 1, true],
      ["node_modules/wrapper/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/index.js", 1],
    ]);
    const layout = resolveAppLayout(app);
    const alternateSpelling = join(dirname(app), "moshi hub.app");
    if (existsSync(alternateSpelling)) expect(resolveAppLayout(alternateSpelling)).toEqual(layout);
    const before = collectPackageLedger(layout);
    const original = join(resources, "app.asar.unpacked", "out", "main", "shared.bin");
    writeFileSync(original, Buffer.alloc(17));
    linkSync(original, join(dirname(original), "shared-copy.bin"));
    linkSync(original, join(resources, "remote-daemon", "shared.bin"));
    const after = collectPackageLedger(layout);
    expect(after.app.bytes - before.app.bytes).toBe(17);
    expect(after.asarUnpacked.total.bytes - before.asarUnpacked.total.bytes).toBe(17);
    expect(after.asarUnpacked.byTopLevel["out/main"].bytes - before.asarUnpacked.byTopLevel["out/main"].bytes).toBe(17);
    expect(after.resources["remote-daemon"].bytes - before.resources["remote-daemon"].bytes).toBe(17);
    expect(after.residues.claudePlatformPackages).toEqual([
      "app.asar.unpacked:node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64",
      "app.asar:node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64",
      "app.asar:node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64",
      "app.asar:node_modules/wrapper/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64",
    ]);
  });

  it("handles unpacked distribution layouts and rejects ambiguous or truncated artifacts", () => {
    const { root, asar } = appFixture();
    const linux = join(root, "linux-unpacked", "resources");
    mkdirSync(linux, { recursive: true });
    writeFileSync(join(linux, "app.asar"), readFileSync(asar));
    expect(() => resolveAppLayout(root)).toThrow("found 2");
    const layout = resolveAppLayout(linux);
    expect(collectPackageLedger(layout).app).toBeNull();
    writeFileSync(layout.asarPath, Buffer.alloc(8));
    expect(() => collectPackageLedger(layout)).toThrow("Invalid ASAR index size");
  });

  it("resolves ELO.app v0.20.0 bundles cleanly", () => {
    const root = mkdtempSync(join(tmpdir(), "elo-pkg-test-"));
    temporary.push(root);
    const app = join(root, "mac-arm64", "ELO.app");
    const resources = join(app, "Contents", "Resources");
    const asar = join(resources, "app.asar");
    mkdirSync(resources, { recursive: true });
    createAsar(asar, [
      ["package.json", '{"version":"0.20.0"}'],
      ["out/main/index.js", 12],
      ["out/renderer/index.html", 8],
    ]);
    const layout = resolveAppLayout(root);
    expect(layout.bundle).toBe(realpathSync.native(app));
    expect(layout.isMacApp).toBe(true);
    expect(readAsarAppVersion(layout.asarPath)).toBe("0.20.0");
    expect(collectPackageLedger(layout).app.bytes).toBeGreaterThan(0);
  });
});

describe("macOS memory ledger", () => {
  it("parses vmmap current and peak independently and accepts footprint bytes", () => {
    const summary = `Process:         Moshi Hub Helper (Renderer) [1234]
Path:            /Applications/Moshi Hub.app/Contents/Frameworks/Moshi Hub Helper (Renderer).app
Code Type:       ARM64
Physical footprint:         242.7M
Physical footprint (peak):  1.3G
ReadOnly portion of Libraries: Total=1.2G resident=0K(0%) swapped_out_or_unallocated=1.2G(100%)
=== Summary for process 1234
REGION TYPE                        VIRTUAL   RESIDENT      DIRTY    SWAPPED
TOTAL                                12.3G     500.1M     432.0M         0K`;
    expect(parseFootprint(summary)).toEqual({
      physicalFootprintBytes: Math.round(242.7 * 1024 ** 2),
      lifetimePeakFootprintBytes: Math.round(1.3 * 1024 ** 3),
    });
    expect(parseFootprint("  Physical footprint: 17,825,792 bytes").physicalFootprintBytes).toBe(17_825_792);
    expect(parseFootprint("Footprint: 17,825,792 B (16384 bytes per page)").physicalFootprintBytes).toBe(17_825_792);
    expect(parseFootprint("Physical footprint (peak): 32M").physicalFootprintBytes).toBeNull();
    expect(parseFootprint("footprint: Unable to analyze process").physicalFootprintBytes).toBeNull();
  });

  it("finds a selected main tree and records unrecognized processes with the matched runtime", () => {
    const executable = "/Applications/Moshi Hub.app/Contents/MacOS/Moshi Hub";
    const base = "/Applications/Moshi Hub.app/Contents";
    const runtimeDir = "/Users/bench/Library/Application Support/moshi-hub/daemon";
    const commands = [
      [10, 1, executable],
      [11, 10, `${base}/Frameworks/Renderer Helper --type=renderer`],
      [12, 10, `${base}/Frameworks/GPU Helper --type=gpu-process`],
      [13, 10, `${base}/Frameworks/Helper --type=utility --utility-sub-type=network.mojom.NetworkService`],
      [14, 10, `${executable} ${base}/Resources/app.asar.unpacked/out/plugins/knowledge/dist/knowledge-worker.mjs`],
      [15, 10, `${base}/Frameworks/Helper --type=utility --utility-sub-type=audio.mojom.AudioService`],
      [16, 1, `/tmp/Moshi Hub Daemon.app/Contents/MacOS/Moshi Hub Daemon Helper --max-old-space-size=1024 /tmp/runtime/out/daemon/daemon-entry.js --runtime-dir ${runtimeDir} --daemon-version 0.12.6 --ready ipc`],
      [17, 1, `/tmp/moshi-daemon daemon --daemon-version=1.0.1 --runtime-dir=${runtimeDir}`],
      [18, 16, "/bin/zsh -l"],
      [19, 1, "/Applications/Moshi Hub Preview.app/Contents/MacOS/Moshi Hub Preview"],
      [20, 1, "/tmp/moshi-daemon daemon --runtime-dir /tmp/unrelated --daemon-version 1.0.2"],
      [21, 10, `/usr/bin/ssh -T example ${base}/MacOS/Moshi Hub --type=renderer`],
      [22, 10, "/opt/homebrew/bin/node /tmp/plugins/knowledge/dist/knowledge-worker.mjs"],
      [23, 18, "/usr/bin/ssh -T another-host"],
      [24, 1, `/bin/zsh -c /tmp/moshi-daemon daemon --runtime-dir ${runtimeDir}`],
      [25, 10, "/opt/homebrew/bin/node /tmp/task.mjs /tmp/knowledge-worker.mjs"],
    ];
    const list = parseProcessList(commands.map(([pid, ppid, args]) => ` ${pid}  ${ppid}  128 Fri Dec  4 09:05:02 2026 ${args}`).join("\n"));
    const scoped = findMoshiProcesses(list, { executable, runtimeDir });
    expect(scoped.processes.map(({ pid, role }) => [pid, role])).toEqual([
      [10, "main"], [11, "renderer"], [12, "gpu"], [13, "network"], [14, "knowledge-worker"],
      [15, "other-helper"], [16, "daemon"], [17, "daemon"], [22, "knowledge-worker"],
    ]);
    expect(scoped.workloadProcesses.map(({ pid }) => pid)).toEqual([18, 21, 23, 25]);
    expect(scoped.unrecognizedRuntimeProcesses.map(({ pid }) => pid)).toEqual([24]);
    expect(scoped.processes[0].rssBytes).toBe(131072);
    expect(scoped.processes[6]).toMatchObject({ engine: "node", version: "0.12.6" });
    expect(scoped.processes[7]).toMatchObject({ engine: "rust", version: "1.0.1" });
    expect(classifyProcess("/tmp/moshi-daemon daemon")).toMatchObject({ engine: "rust", version: null });
    expect(() => findMoshiProcesses(list, { executable, runtimeDir, mainPid: 19 })).toThrow("found 0");
  });

  it("counts Uplink daemon and SSH proxy memory without treating wrappers or remote serve as desktop helpers", () => {
    const executable = "/Applications/ELO.app/Contents/MacOS/ELO";
    const runtimeDir = "/tmp/ELO profile";
    const rows = [
      [10, 1, executable],
      [11, 1, `/tmp/ELO bin/elo-uplink daemon --runtime-dir=${runtimeDir}`],
      [12, 10, "/usr/bin/ssh dev"],
      [13, 12, "/Applications/ELO.app/Contents/Resources/bin/elo-uplink proxy --socket /tmp/sock --host dev"],
      [14, 1, "elo-uplink proxy --runtime-dir /tmp/ELO profile"],
      [15, 1, "/bin/zsh -c /tmp/elo-uplink daemon --runtime-dir /tmp/ELO profile"],
      [16, 1, "/tmp/elo-uplink serve --runtime-dir /tmp/ELO profile"],
      [17, 1, "/tmp/elo-uplink daemon --runtime-dir /tmp/other"],
    ].map(([pid, ppid, command]) => ({ pid, ppid, command, rssBytes: 100 }));
    const tree = findMoshiProcesses(rows, { executable, runtimeDir });
    expect(tree.processes.map(({ pid }) => pid)).toEqual([10, 11, 13, 14]);
    expect(tree.workloadProcesses.map(({ pid }) => pid)).toEqual([12]);
    expect(tree.unrecognizedRuntimeProcesses.map(({ pid }) => pid)).toEqual([15, 16]);
    for (const row of tree.processes.slice(1)) expect(row).toMatchObject({ role: "daemon", engine: "rust" });
    expect(buildMemorySample(tree, tree, new Map()).byRole.daemon.rssBytes).toBe(300);
  });

  it("excludes workload and unrecognized runtime churn from product totals and sample stability", () => {
    const executable = "/Applications/Moshi Hub.app/Contents/MacOS/Moshi Hub";
    const runtimeDir = "/tmp/moshi-daemon-runtime";
    const startedAt = "Fri Dec 4 09:05:02 2026";
    const main = { pid: 10, ppid: 1, startedAt, command: executable, rssBytes: 400 };
    const ssh = { pid: 11, ppid: 10, startedAt, command: "/usr/bin/ssh host", rssBytes: 200 };
    const shell = { ...ssh, pid: 12, command: "/bin/zsh" };
    const renderer = { ...ssh, pid: 13, command: executable + " --type=renderer" };
    const unrecognized = { ...ssh, pid: 14, ppid: 1, command: `/usr/bin/python3 /tmp/launcher.py /tmp/daemon-entry.js --runtime-dir ${runtimeDir}` };
    const options = { executable, runtimeDir };
    const before = findMoshiProcesses([main, ssh, unrecognized], options);
    const after = findMoshiProcesses([main, shell], options);
    const measurements = new Map([[10, { physicalFootprintBytes: 300 }], [11, { physicalFootprintBytes: 200 }], [14, { physicalFootprintBytes: 200 }]]);
    const sample = buildMemorySample(before, after, measurements);
    expect(sample.processSetStable).toBe(true);
    expect(sample.processes.map(({ pid }) => pid)).toEqual([10]);
    expect(sample.workloadProcesses).toEqual([{ pid: 11, ppid: 10, startedAt, rssBytes: 200 }]);
    expect(sample.unrecognizedRuntimeProcesses).toEqual([{ pid: 14, ppid: 1, startedAt, rssBytes: 200 }]);
    expect(sample.totals).toEqual({ processCount: 1, physicalFootprintBytes: 300, rssBytes: 400 });
    expect(sample.byRole["other-helper"].processCount).toBe(0);
    expect(buildMemoryLedger(null, { samples: [sample] }).singleProcessPeak.map(({ pid }) => pid)).toEqual([10]);
    const productChange = findMoshiProcesses([main, shell, renderer], options);
    expect(buildMemorySample(before, productChange, measurements)).toMatchObject({
      processSetStable: false, totals: { physicalFootprintBytes: null, rssBytes: null },
    });
  });

  it("retains individual peaks, including across different phases, without a sum", () => {
    const process = (pid, value) => ({
      pid, role: "renderer", startedAt: "Fri Dec  4 09:05:02 2026",
      physicalFootprintBytes: value, lifetimePeakFootprintBytes: 700, rssBytes: value + 20, source: "proc_pid_rusage",
    });
    const sample = (a, b) => ({ processes: [process(1, a), process(2, b)], totals: { physicalFootprintBytes: a + b } });
    const idle = { samples: [sample(40, 50)] };
    const active = { samples: [sample(200, 70), sample(60, 300)] };
    const report = buildMemoryLedger(idle, active);
    expect(report.singleProcessPeak.filter(({ phase }) => phase === "active").map(({ observedFootprint }) => observedFootprint.bytes))
      .toEqual([200, 300]);
    expect(report.active.samples.map(({ totals }) => totals.physicalFootprintBytes)).toEqual([270, 360]);
    expect(report.singleProcessPeak[0].lifetimeFootprint.bytes).toBe(700);
  });

  it("reads system-wide vm_stat pressure counters with the reported page size", () => {
    const stats = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nCompressions: 10.\nDecompressions: 4.\nPageins: 30.\nPageouts: 3.\nSwapins: 6.\nSwapouts: 8.";
    expect(parseVmStat(stats)).toEqual({
      pageSize: 16384, pages: { Compressions: 10, Decompressions: 4, Pageins: 30, Pageouts: 3, Swapins: 6, Swapouts: 8 },
    });
    expect(parseVmStat(stats.replace("Swapins:", "Unknown:"))).toBeNull();
  });

  it("recognizes ELO.app, ELO Daemon Helper, and elo-core processes and summarizes shell vs core memory breakdown", () => {
    const executable = "/Applications/ELO.app/Contents/MacOS/ELO";
    const base = "/Applications/ELO.app/Contents";
    const runtimeDir = "/Users/bench/Library/Application Support/moshi-hub/daemon";
    const startedAt = "Fri Dec  4 09:05:02 2026";
    const list = [
      { pid: 100, ppid: 1, startedAt, command: executable, rssBytes: 100 },
      { pid: 101, ppid: 100, startedAt, command: `${base}/Frameworks/ELO Helper (Renderer).app/Contents/MacOS/ELO Helper (Renderer) --type=renderer`, rssBytes: 300 },
      { pid: 102, ppid: 100, startedAt, command: `${base}/Frameworks/ELO Helper (GPU).app/Contents/MacOS/ELO Helper (GPU) --type=gpu-process`, rssBytes: 200 },
      { pid: 103, ppid: 1, startedAt, command: `/tmp/ELO Daemon.app/Contents/MacOS/ELO Daemon Helper /tmp/runtime/out/daemon/daemon-entry.js --runtime-dir ${runtimeDir} --daemon-version 0.20.0`, rssBytes: 80 },
      { pid: 104, ppid: 1, startedAt, command: `/Applications/ELO.app/Contents/Resources/elo-core serve --runtime-dir ${runtimeDir}`, rssBytes: 40 },
      { pid: 105, ppid: 1, startedAt, command: `/bin/zsh -c /tmp/elo-core --runtime-dir ${runtimeDir}`, rssBytes: 10 },
    ];
    const scoped = findMoshiProcesses(list, { executable, runtimeDir });
    expect(scoped.processes.map(({ pid, role, engine }) => [pid, role, engine ?? null])).toEqual([
      [100, "main", null],
      [101, "renderer", null],
      [102, "gpu", null],
      [103, "daemon", "node"],
      [104, "daemon", "rust"],
    ]);
    expect(scoped.unrecognizedRuntimeProcesses.map(({ pid }) => pid)).toEqual([105]);
    expect(classifyProcess("/tmp/elo-core serve")).toMatchObject({ role: "daemon", engine: "rust", version: null });

    const measurements = new Map([
      [100, { physicalFootprintBytes: 80, rssBytes: 100 }],
      [101, { physicalFootprintBytes: 240, rssBytes: 300 }],
      [102, { physicalFootprintBytes: 160, rssBytes: 200 }],
      [103, { physicalFootprintBytes: 80, rssBytes: 80 }],
      [104, { physicalFootprintBytes: 40, rssBytes: 40 }],
    ]);
    const sample = buildMemorySample(scoped, scoped, measurements);
    const ledger = buildMemoryLedger({ samples: [sample] }, null);
    const breakdown = summarizeShellMemoryBreakdown(ledger);
    expect(breakdown.active).toBeNull();
    expect(breakdown.idle).toMatchObject({
      sampleCount: 1,
      productTotal: { physicalFootprintBytes: 600, rssBytes: 720 },
      electronShell: { physicalFootprintBytes: 480, rssBytes: 600 },
      coreServices: { physicalFootprintBytes: 120, rssBytes: 120 },
      electronShellSharePct: { physicalFootprintBytes: 80, rssBytes: 83.33 },
    });
  });
});

it("bridges the CoreGraphics window list before counting normal windows for the main PID", () => {
  const windowsRef = {};
  const windows = [
    { kCGWindowOwnerPID: 80, kCGWindowLayer: 0 },
    { kCGWindowOwnerPID: 80, kCGWindowLayer: 1 },
    { kCGWindowOwnerPID: 81, kCGWindowLayer: 0 },
  ];
  const wrapped = {};
  const screen = { deviceDescription: { objectForKey: () => 7 }, backingScaleFactor: 2 };
  const result = runInNewContext(
    readFileSync(new URL("macos-display.js", import.meta.url), "utf8") + '\nrun(["80", "7"]);',
    {
      ObjC: {
        import() {}, unwrap: (value) => value,
        castRefToObject: (ref) => ref === windowsRef ? wrapped : null,
        deepUnwrap: (object) => object === wrapped ? windows : null,
      },
      $: {
        NSApplication: {}, NSScreen: { screens: { count: 1, objectAtIndex: () => screen } },
        CGDisplayModeGetRefreshRate: () => 120, CGDisplayCopyDisplayMode: () => ({}),
        CGWindowListCopyWindowInfo: () => windowsRef,
      },
    },
  );
  expect(JSON.parse(result).windowCount).toBe(1);
});

const cycle = 1_000_000 / 120;
const baseTs = 10_000_000;
function frame(seq, state = "PRESENTED_ALL", pid = 80) {
  return {
    name: "PipelineReporter", ph: "X", pid, tid: 4,
    ts: baseTs + seq * cycle, dur: cycle / 2,
    args: { chrome_frame_reporter: { state: `STATE_${state}`, layer_tree_host_id: 7, frame_source: "10", frame_sequence: seq } },
  };
}

function displayedFrame(seq) {
  return { name: "Display::FrameDisplayed", ph: "I", pid: 41, tid: 9, ts: baseTs + seq * cycle };
}

function keyboardTrace() {
  const firstId = -2337314948321768001n;
  const inputs = Array.from({ length: 18 }, (_, i) => {
    const id = firstId - 2n * BigInt(i);
    const ts = baseTs + i * 50_000;
    function latencySlice(local, latencyId, ms) {
      const trace = { pid: 80, tid: 6, cat: "latencyInfo", id2: { local } };
      const end = ts + ms * 1000;
      const args = { event_latency: { event_type: "KEY_PRESSED", event_latency_id: String(latencyId) } };
      const stage = "SwapEndToPresentationCompositorFrame";
      return [
        { ...trace, name: "EventLatency", ph: "b", ts, args },
        { ...trace, name: stage, ph: "b", ts: end - 500 },
        { ...trace, name: stage, ph: "e", ts: end },
        { ...trace, name: "EventLatency", ph: "e", ts: end },
      ];
    }
    return [...latencySlice("0x1", id, i + 1), ...latencySlice("0x2", id - 1000n, i + 2)];
  });
  return JSON.stringify({ traceEvents: [...inputs.flat(), frame(1), frame(2)] })
    .replaceAll(/"event_latency_id":"(-\d+)"/g, '"event_latency_id":$1');
}

describe("120 Hz trace", () => {
  it("computes steady cadence, drops, idle exclusions, and keyboard presentation percentiles", () => {
    const states = ["PRESENTED_ALL", "PRESENTED_ALL", "DROPPED", "PRESENTED_ALL", "DROPPED", "DROPPED", "PRESENTED_ALL", "NO_UPDATE_DESIRED", "PRESENTED_ALL"];
    const frames = states.map((state, i) => frame(i + 1, state));
    const keyboard = [12, 22, 32].map((ms, i) => ({
      name: "InputLatency::KeyDown", ph: "X", pid: 80, tid: 6, ts: baseTs + i * 10_000,
      dur: 3000, args: { data: { trace_id: i, presentation_ts: baseTs + i * 10_000 + ms * 1000 } },
    }));
    const stats = parseTrace120Hz({
      traceEvents: [...frames, frame(3, "DROPPED"), ...keyboard,
        { ...keyboard[0], ts: baseTs + 100, args: { data: { trace_id: 10 } } },
        { ...keyboard[0], name: "InputLatency::MouseWheel" }].reverse(),
    }, { minOpportunities: 8 });
    expect(stats.nominalRefreshPeriodMs).toBeCloseTo(8.333333333, 8);
    expect(stats.updateOpportunities).toBe(8);
    expect(stats.missedOpportunities).toBe(3);
    expect(stats.noUpdateOpportunities).toBe(1);
    expect(stats.missRatePct).toBe(37.5);
    expect(stats.longestConsecutiveDroppedFrames).toBe(2);
    expect(stats.missRateGate.passed).toBe(false);
    expect(stats.frameIntervalMs.p50).toBeCloseTo(2 * cycle / 1000, 8);
    expect(stats.frameIntervalMs.p95).toBeCloseTo(2.85 * cycle / 1000, 8);
    expect(stats.frameIntervalMs.p99).toBeCloseTo(2.97 * cycle / 1000, 8);
    expect(stats.keyToPhotonMs).toEqual({ p50: 22, p95: 31, p99: 31.8 });
    expect(stats.keyToPhotonSampleCount).toBe(3);
    expect(stats.keyInputsWithoutPresentation).toBe(1);
  });

  it("retains 18 raw 64-bit key samples and merges keyDown/char reporters at the same process timestamp", () => {
    const raw = keyboardTrace();
    expect(raw).toContain('"event_latency_id":-2337314948321768001');
    expect(raw).toContain('"event_latency_id":-2337314948321768003');
    const result = parseTrace120Hz(raw);
    expect(result.keyToPhotonSampleCount).toBe(18);
    expect(result.keyInputsWithoutPresentation).toBe(0);
    expect(result.keyToPhotonMs.p99).toBeCloseTo(17.83, 10);
    expect(() => parseTrace120Hz(JSON.parse(raw))).toThrow(/unsafe numeric trace ID.*original JSON string/i);
  });

  it("uses precise async identities to separate slices that share a legacy latency id", () => {
    const events = [0, 10_000].map((ts, i) => ({
      name: "EventLatency", ph: "X", pid: 80, tid: 6, cat: "latencyInfo", ts,
      id2: { local: String(9007199254740992n + BigInt(i)) },
      args: { event_latency: { event_type: "KEY_PRESSED", event_latency_id: "7" }, presentation_ts: ts + 1000 },
    }));
    const raw = JSON.stringify(events).replaceAll(/"local":"(\d+)"/g, '"local":$1');
    expect(parseTrace120Hz(raw).keyToPhotonSampleCount).toBe(2);
    expect(() => parseTrace120Hz(JSON.parse(raw))).toThrow(/unsafe numeric trace ID.*original JSON string/i);
    const legacy = { name: "InputLatency::KeyDown", ph: "X", pid: 80, ts: 10, args: { trace_id: 7, presentation_ts: 1000 } };
    expect(parseTrace120Hz([events[0], legacy]).keyToPhotonSampleCount).toBe(1);
  });

  it("passes a stable reporter stream and fails at exactly 1%", () => {
    const steady = Array.from({ length: 100 }, (_, i) => frame(i));
    const options = { minOpportunities: 100 };
    const result = parseTrace120Hz(steady, options);
    expect(result.missRateGate.passed).toBe(true);
    expect(result.longestConsecutiveDroppedFrames).toBe(0);
    expect(result.frameIntervalMs.p99).toBeCloseTo(cycle / 1000, 8);
    steady[28] = frame(28, "DROPPED");
    expect(parseTrace120Hz(steady, options)).toMatchObject({ missRatePct: 1, missRateGate: { passed: false } });
  });

  it("requires 60 seconds of nominal update opportunities by default", () => {
    const steady = Array.from({ length: 7200 }, (_, i) => frame(i));
    expect(parseTrace120Hz(steady.slice(1)).missRateGate).toMatchObject({
      passed: null, minOpportunities: 7200, reasons: ["insufficient-opportunities"],
    });
    expect(parseTrace120Hz(steady).missRateGate).toMatchObject({ passed: true, reasons: [] });
  });

  it("deducts 200 consecutive idle frames from the full-window cross-check", () => {
    const frames = Array.from({ length: 7400 }, (_, i) =>
      frame(i, i >= 2000 && i < 2200 ? "NO_UPDATE_DESIRED" : "PRESENTED_ALL"));
    expect(parseTrace120Hz(frames)).toMatchObject({
      updateOpportunities: 7200, noUpdateOpportunities: 200, missRatePct: 0,
      missRateGate: { passed: true, presentationCrossCheck: { missedOpportunities: 0, difference: 0 } },
    });
  });

  it.each([
    { rate: 2, every: 50, passed: false },
    { rate: 0.5, every: 200, passed: true },
  ])("cross-checks $rate% partial presentations with complete presentation intervals", ({ rate, every, passed }) => {
    const frames = Array.from({ length: 7200 }, (_, i) =>
      frame(i, i % every === 1 ? "PRESENTED_PARTIAL" : "PRESENTED_ALL"));
    const result = parseTrace120Hz(frames);
    expect(result).toMatchObject({
      missRatePct: rate, presentedFrameCount: frames.length, missedOpportunities: frames.length / every,
      missRateGate: { passed, reasons: [], presentationCrossCheck: { missedOpportunities: result.missedOpportunities, difference: 0 } },
    });
  });

  it("deducts idle frames from explicit display track totals and clamps at zero", () => {
    const frames = [frame(0), frame(1, "NO_UPDATE_DESIRED"), frame(2, "NO_UPDATE_DESIRED"), frame(3)];
    const options = { displayTrack: "Display::FrameDisplayed:41:9", minOpportunities: 2 };
    for (const displayed of [[0, 3], [0, 1, 2, 3]]) {
      expect(parseTrace120Hz([...frames, ...displayed.map(displayedFrame)], options)).toMatchObject({
        presentationSource: options.displayTrack, presentedFrameCount: displayed.length,
        missRateGate: { passed: true, reasons: [], presentationCrossCheck: { missedOpportunities: 0, difference: 0 } },
      });
    }
  });

  it("fails at the threshold even when an explicit display track disagrees", () => {
    const frames = Array.from({ length: 100 }, (_, i) => frame(i, i === 10 ? "DROPPED" : "PRESENTED_ALL"));
    const result = parseTrace120Hz([...frames, displayedFrame(0), displayedFrame(99)], {
      displayTrack: "Display::FrameDisplayed:41:9", minOpportunities: 100,
    });
    expect(result).toMatchObject({
      missRatePct: 1, missRateGate: {
        passed: false, reasons: ["presentation-miss-count-disagreement"],
        presentationCrossCheck: { missedOpportunities: 98, difference: 97 },
      },
    });
  });

  it("fails at 100% misses without any complete presentation intervals", () => {
    const frames = Array.from({ length: 100 }, (_, i) => frame(i, "DROPPED"));
    const result = parseTrace120Hz([...frames, displayedFrame(0), displayedFrame(99)], { minOpportunities: 100 });
    expect(result).toMatchObject({
      missRatePct: 100, presentationSource: "Display::FrameDisplayed:41:9", frameIntervalSampleCount: 1,
      missRateGate: {
        passed: false, reasons: ["insufficient-presentation-intervals"],
        presentationCrossCheck: { missedOpportunities: null, difference: null },
      },
    });
  });

  it("counts a late complete frame merged into the same swap as a miss", () => {
    const frames = Array.from({ length: 5 }, (_, i) => frame(i + 1));
    const swap = frames[2].ts + frames[2].dur;
    frames[1].args.presentation_ts = swap;
    frames[2].args.presentation_ts = swap;
    const result = parseTrace120Hz(frames, { minOpportunities: 5 });
    expect(result).toMatchObject({
      updateOpportunities: 5, missedOpportunities: 1, presentedFrameCount: 4,
      longestConsecutiveDroppedFrames: 1, missRatePct: 20,
      missRateGate: { passed: false, reasons: [], presentationCrossCheck: { missedOpportunities: 1, difference: 0 } },
    });
  });

  it("leaves a below-threshold gate undecided on presentation disagreement", () => {
    const slow = Array.from({ length: 4 }, (_, i) => frame(i + 1));
    slow.forEach((report, i) => { report.args.presentation_ts = baseTs + (3 * i + 2) * cycle; });
    expect(parseTrace120Hz(slow, { minOpportunities: 4 }).missRateGate).toMatchObject({
      passed: null, reasons: ["presentation-miss-count-disagreement"],
      presentationCrossCheck: { missedOpportunities: 6, difference: 6 },
    });
  });

  it.each([
    { reason: "sequence-gaps", middle: [] },
    { reason: "unclassified-opportunities", middle: [frame(2, "UNKNOWN")] },
  ])("does not cross-check presentation intervals across $reason", ({ reason, middle }) => {
    const frames = [frame(1), ...middle, frame(3), frame(4)];
    expect(parseTrace120Hz(frames, { minOpportunities: 3 }).missRateGate).toMatchObject({
      passed: null, reasons: [reason],
      presentationCrossCheck: { missedOpportunities: 0, difference: 0 },
    });
  });

  it("pairs async reporter events, excludes incomplete opportunities from a gate, and selects a single stream", () => {
    const first = frame(1);
    const args = { "frame_reporter.state": "STATE_PRESENTED_ALL", "frame_reporter.layer_tree_host_id": 7,
      "frame_reporter.frame_source": "10", "frame_reporter.frame_sequence": 1 };
    const events = [
      { ...first, ph: "b", id2: { local: "0x1" }, args },
      { ...first, ph: "e", id2: { local: "0x1" }, ts: first.ts + cycle / 2, args: {} },
      { ...frame(3), ph: "b", id2: { local: "0x2" } },
      frame(2, "PRESENTED_PARTIAL"),
      frame(1, "PRESENTED_ALL", 81),
    ];
    expect(parseTrace120Hz(events).missRateGate.passed).toBeNull();
    const selected = parseTrace120Hz(events, { frameStream: "80:7:10", refreshHz: 60, minOpportunities: 2 });
    expect(selected).toMatchObject({
      nominalRefreshPeriodMs: 1000 / 60, updateOpportunities: 2, missedOpportunities: 1,
      incompleteReporters: 1, missRateGate: { passed: null, reasons: ["incomplete-reporters", "insufficient-presentation-intervals"] },
    });
    expect(parseTrace120Hz(events, {
      frameStream: "80:7:10", endUs: baseTs + 2.5 * cycle, minOpportunities: 2,
    }).missRateGate.passed).toBe(false);
  });

  it("uses presentation feedback, distinguishes CPU/swap spans, and accepts documented legacy async events", () => {
    const graphics = { name: "Graphics.Pipeline.DrawAndSwap", pid: 41, tid: 9, cat: "viz,benchmark" };
    const display = { name: "Display::DrawAndSwap", pid: 41, tid: 9, ph: "X", ts: 2000, dur: 300 };
    const events = [
      { ...graphics, ph: "S", id: "first", ts: 0 }, { ...graphics, ph: "F", id: "first", ts: cycle },
      { ...graphics, ph: "S", id: "second", ts: cycle + 1 }, { ...graphics, ph: "F", id: "second", ts: cycle * 2 },
      { ...graphics, ph: "b", id2: { local: "canceled" }, ts: cycle + 2 },
      { ...graphics, ph: "e", id2: { local: "canceled" }, ts: cycle + 3, args: { status: "canceled" } },
      display,
      { name: "InputLatency::KeyPressed", pid: 41, tid: 9, ts: 3000, ph: "X", dur: 5000 },
      { name: "EventLatency", pid: 41, tid: 10, ts: 5000, ph: "B", args: { event_latency: { event_type: "KEY_PRESSED" } } },
      { name: "Wait", pid: 41, tid: 10, ts: 6000, ph: "B" },
      { pid: 41, tid: 10, ts: 7000, ph: "E" },
      { name: "SwapEndToPresentationCompositorFrame", pid: 41, tid: 10, ts: 8000, ph: "X", dur: 9000 },
      { pid: 41, tid: 10, ts: 17_000, ph: "E" },
    ];
    const result = parseTrace120Hz(events);
    expect(result.presentationSource).toBe("Graphics.Pipeline.DrawAndSwap:41:9");
    expect(result.frameIntervalMs.p50).toBeCloseTo(cycle / 1000);
    expect(result.missRatePct).toBeNull();
    expect(result.keyToPhotonMs.p50).toBe(12);
    expect(result.keyInputsWithoutPresentation).toBe(1);
    expect(parseTrace120Hz([display]).presentedFrameCount).toBe(0);
    expect(parseTrace120Hz([{ ...display, name: "Display::FrameDisplayed", ph: "I" }]).presentedFrameCount).toBe(1);
  });

  it("does not turn timestamp gaps or an idle-only trace into observed drops", () => {
    const sparse = parseTrace120Hz([frame(1), frame(120), frame(121, "DROPPED"), frame(125, "DROPPED")]);
    expect(sparse.updateOpportunities).toBe(4);
    expect(sparse.longestConsecutiveDroppedFrames).toBe(1);
    expect(sparse.sequenceGapCount).toBe(2);
    expect(parseTrace120Hz([frame(1, "NO_UPDATE_DESIRED")]).missRateGate.passed).toBeNull();
  });
});

describe("comparison and CLI", () => {
  const gitShallow = execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8",
  }).trim() === "true";

  it("reports after-minus-before sizes, snapshot medians, and percentage-point differences", () => {
    const baseline = (app, footprint, missRate, p99, hz) => ({
      meta: { displayRefreshHz: hz, asarSha256: String(app) },
      package: { app: { bytes: app } },
      memory: { active: { samples: footprint.map((bytes) => ({ totals: { physicalFootprintBytes: bytes } })) } },
      trace: { missRatePct: missRate, keyToPhotonMs: { p99 }, missRateGate: { passed: missRate < 1 } },
      workload: { track: 3 },
    });
    const diff = compareBaselines(baseline(4000, [30, 50], 2, null, 120), baseline(3000, [20, 40], 0.5, 20, 60));
    expect(diff.buildChanges).toEqual([{ field: "asarSha256", before: "4000", after: "3000" }]);
    expect(diff.package.appBytes).toEqual({ before: 4000, after: 3000, delta: -1000 });
    expect(diff.memory.active.totalMedian.physicalFootprintBytes).toEqual({ before: 40, after: 30, delta: -10 });
    expect(diff.trace.missRatePct).toEqual({ before: 2, after: 0.5, delta: -1.5 });
    expect(diff.trace.keyToPhotonMs.p99).toEqual({ before: null, after: 20, delta: null });
    expect(diff.trace.missRateGate).toEqual({ before: false, after: true });
    expect(diff.trace.contextDifferences).toContainEqual({ field: "displayRefreshHz", before: 120, after: 60 });
  });

  it("compares update opportunities and the largest single-process peaks for each phase and role", () => {
    const peak = (pid, phase, role, bytes) => ({ pid, phase, role, observedFootprint: { bytes } });
    const before = {
      memory: { singleProcessPeak: [peak(1, "active", "renderer", 300), peak(2, "active", "renderer", 170), peak(2, "idle", "renderer", 100)] },
      trace: { updateOpportunities: 7000 },
    };
    const after = {
      memory: { singleProcessPeak: [peak(5, "active", "renderer", 250), peak(6, "active", "gpu", 210)] },
      trace: { updateOpportunities: 7200 },
    };
    const diff = compareBaselines(before, after);
    expect(diff.memory.singleProcessPeak.active.renderer.observedFootprintBytes).toEqual({ before: 300, after: 250, delta: -50 });
    expect(diff.memory.singleProcessPeak.active.gpu.observedFootprintBytes).toEqual({ before: null, after: 210, delta: null });
    expect(diff.memory.singleProcessPeak.idle.renderer.observedFootprintBytes).toEqual({ before: 100, after: null, delta: null });
    expect(diff.trace.updateOpportunities).toEqual({ before: 7000, after: 7200, delta: 200 });
  });

  it("validates CLI options", () => {
    expect(() => parseCli(["--mode", "memory"])).toThrow("--phase");
    expect(() => parseCli(["--mode", "trace"])).toThrow("--trace");
    expect(() => parseCli(["--refresh-hz", "Infinity"])).toThrow("--refresh-hz");
    expect(() => parseCli(["--min-opportunities", "0"])).toThrow("--min-opportunities");
    expect(parseCli(["--mode", "memory", "--phase", "idle", "--shell-baseline"])["shell-baseline"]).toBe(true);
  });

  function collectTraceFixture(raw, extraArgs = []) {
    const { root, app } = appFixture();
    const path = join(root, "trace.json");
    const out = join(root, "baseline.json");
    writeFileSync(path, raw);
    execFileSync(process.execPath, [
      fileURLToPath(new URL("collect-baseline.mjs", import.meta.url)), "--mode", "trace", "--app", app,
      "--trace", path, "--out", out, "--refresh-hz", "120", "--min-opportunities", "2", ...extraArgs,
    ]);
    return JSON.parse(readFileSync(out));
  }

  it.skipIf(gitShallow)("writes an ancestor-verified trace report through the entry point", () => {
    const result = collectTraceFixture(JSON.stringify({ traceEvents: [frame(1), frame(2)] }));
    expect(result.meta).toMatchObject({ ancestorVerified: true, gitShallow: false, appVersion: "0.12.6", displayRefreshHz: 120 });
    expect(result.trace).toMatchObject({
      updateOpportunities: 2, missRatePct: 0, refreshSource: "refresh-hz", missRateGate: { minOpportunities: 2, passed: true },
    });
    expect(result.package).toBeNull();
  });

  it("reports shallow status with the ancestor check skipped and preserves raw latency ids through the CLI", () => {
    const result = collectTraceFixture(keyboardTrace(), ["--skip-ancestor-check"]);
    expect(result.meta).toMatchObject({ ancestorVerified: null, gitShallow });
    expect(result.meta.gitCommit).toMatch(/^[a-f0-9]{40}$/);
    expect(result.trace.keyToPhotonSampleCount).toBe(18);
    expect(result.trace.keyToPhotonMs.p99).toBeCloseTo(17.83, 10);
  });
});
