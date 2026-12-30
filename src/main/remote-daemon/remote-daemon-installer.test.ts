import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, type TestContext } from "vitest";

import type { HostRecord } from "../../shared/contracts";
import type { SshAskpassService } from "../hosts/ssh-askpass";
import { KeychainSshRunner } from "../remote";
// @ts-expect-error Shared CLI manifest builder has no declaration file.
import { createBuildManifest } from "../../../scripts/remote-daemon/daemon-build-inputs.mjs";
import { RemoteDaemonArtifacts, parseRemoteDaemonManifest } from "./remote-daemon-artifacts";
import {
  RemoteDaemonError,
  RemoteDaemonInstaller,
  archFromMachine,
  parseGlibcVersion,
  parseProbe,
  type RemoteDaemonTransport,
} from "./remote-daemon-installer";
import { HEARTBEAT_SCRIPT, PROBE_READONLY_SCRIPT, START_SCRIPT, parseScriptOutput } from "./remote-daemon-scripts";
import { ensureDaemonSocketDir, resolveDaemonSocketPath } from "../../daemon/endpoint/daemon-socket-endpoint-path";

const host: HostRecord = {
  id: "host-1",
  displayName: "Linux box",
  address: "10.0.0.5",
  sshPort: 22,
  username: "dev",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-11-19T00:00:00.000Z",
  updatedAt: "2026-11-19T00:00:00.000Z",
};

const askpass = { environmentForHost: async () => ({}) } as unknown as SshAskpassService;
const NODE_VERSION = "24.22.3";

const execute = promisify(execFile);
async function supportsProcessListing() {
  if (process.platform !== "darwin") return true;
  try {
    await execute("ps", ["-ww", "-o", "args=", "-p", String(process.pid)]);
    return true;
  } catch {
    return false;
  }
}
const canInspectProcesses = await supportsProcessListing();

// Cache only archive bytes. Every upload still reads a private file in its host's scratch directory.
const archives = new Map<string, Promise<Buffer>>();
async function archive(key: string, source: string, destination: string) {
  let bytes = archives.get(key);
  if (!bytes) {
    bytes = execute("tar", ["-czf", "-", "-C", source, "."], { encoding: "buffer" }).then(({ stdout }) => stdout);
    archives.set(key, bytes);
  }
  writeFileSync(destination, await bytes);
}

function dispose(scratch: string) {
  try {
    // Only the stand-in writes these markers. Endpoint files can contain deliberately
    // reused or invented PIDs, or disappear when an installation is pruned.
    for (const name of readdirSync(scratch)) {
      const pid = /^argv-(\d+)$/u.exec(name)?.[1];
      if (!pid) continue;
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function findFiles(dir: string, match: (name: string) => boolean): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findFiles(path, match));
    else if (match(entry.name)) found.push(path);
  }
  return found;
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// A daemon stand-in: takes the pid file like the real one, prints the ready line on stdout, and
// stays until SIGTERM. A second one of the same endpoint finds the pid alive and exits 20.
const FAKE_DAEMON = String.raw`
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
const arg = (name) => process.argv[process.argv.indexOf('--' + name) + 1]
const runtimeDir = arg('runtime-dir'), version = arg('daemon-version')
const name = 'moshi-v1-' + version
const marker = process.env.MOSHI_TEST_SCRATCH + '/argv-' + process.pid
writeFileSync(marker, process.argv.join(' '))
process.on('exit', () => rmSync(marker, { force: true }))
const pidPath = runtimeDir + '/' + name + '.pid'
try {
  writeFileSync(pidPath, JSON.stringify({ pid: process.pid, startedAtMs: Date.now(), launchNonce: arg('launch-nonce') }), { flag: 'wx' })
} catch {
  const pid = JSON.parse(readFileSync(pidPath, 'utf8')).pid
  let alive = true
  try { process.kill(pid, 0) } catch { alive = false }
  if (alive) {
    process.stdout.write('MOSHI_DAEMON_UNAVAILABLE {"reason":"occupied"}\n')
    process.exit(20)
  }
  writeFileSync(pidPath, JSON.stringify({ pid: process.pid, startedAtMs: Date.now(), launchNonce: arg('launch-nonce') }))
}
const tokenPath = runtimeDir + '/' + name + '.token'
writeFileSync(tokenPath, 'token-of-' + version + '-' + process.pid, { mode: 0o600 })
process.on('SIGTERM', () => { rmSync(pidPath, { force: true }); rmSync(tokenPath, { force: true }); process.exit(0) })
process.on('SIGHUP', () => {})
const ready = { type: 'ready', pid: process.pid, startedAtMs: Date.now(), launchNonce: arg('launch-nonce'), daemonVersion: version, protocolVersion: 1, socketPath: runtimeDir + '/' + name + '.sock', tokenPath: runtimeDir + '/' + name + '.token', home: process.env.HOME, launchFlags: process.argv.slice(-2) }
process.stdout.write('MOSHI_DAEMON_READY ' + JSON.stringify(ready) + '\n')
setInterval(() => {}, 1000)
`;

type Fixture = {
  scratch: string;
  home: string;
  runner: KeychainSshRunner;
  uploads: string[];
  transport: RemoteDaemonTransport;
  build: (version: string, sourceHash?: string, buildTag?: string) => Promise<RemoteDaemonArtifacts>;
  installer: (artifacts: RemoteDaemonArtifacts, options?: Partial<ConstructorParameters<typeof RemoteDaemonInstaller>[0]>) => RemoteDaemonInstaller;
  root: string;
};

async function buildDarwinDaemon(scratch: string, target: "darwin-arm64" | "darwin-x64"): Promise<RemoteDaemonArtifacts> {
  const stage = join(scratch, "rust");
  mkdirSync(stage);
  const executable = join(stage, "moshi-daemon");
  // Keep the real Rust command line (moshi-daemon daemon ...) visible to ps.
  writeFileSync(executable, `#!${process.execPath}
if (process.argv[2] === 'version') process.exit(0)
if (process.argv[2] !== 'daemon') process.exit(2)
${FAKE_DAEMON}`, { mode: 0o755 });
  const file = `moshi-daemon-${target}.tar.gz`;
  const path = join(scratch, file);
  await archive(file, stage, path);
  const rust = {
    sourceHash: "a".repeat(64), executableSha256: sha256(executable),
    daemon: { file, sha256: sha256(path), size: statSync(path).size },
  };
  const manifest = createBuildManifest({
    version: "1.0.0", release: true, protocolVersion: 1, epoch: "1", targets: { [target]: { rust } },
  });
  writeFileSync(join(scratch, "manifest.json"), JSON.stringify(manifest));
  return RemoteDaemonArtifacts.load(scratch);
}

/**
 * A "remote host" on this machine: a stand-in ssh that runs the serialized remote command with
 * sh under a scratch HOME, and a PATH whose uname, getconf say Linux x86_64 with glibc.
 */
function fixture({ onTestFinished }: Pick<TestContext, "onTestFinished">, hostFacts: { os?: string; machine?: string; libc?: string } = {}, baseDir = tmpdir()): Fixture {
  const dir = mkdtempSync(join(baseDir, "moshi-rd-"));
  onTestFinished(() => dispose(dir));
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(join(bin, "uname"), `#!/bin/sh\ncase "$1" in -s) echo ${hostFacts.os ?? "Linux"} ;; -m) echo ${hostFacts.machine ?? "x86_64"} ;; *) echo ${hostFacts.os ?? "Linux"} ;; esac\n`);
  writeFileSync(join(bin, "getconf"), `#!/bin/sh\necho '${hostFacts.libc ?? "glibc 2.39"}'\n`);
  // A restricted macOS host may deny ps. In that case expose only the stand-in's
  // actual argv, captured at launch. The scripts still check liveness, nonce and version.
  if (!canInspectProcesses) {
    writeFileSync(join(bin, "ps"), `#!/bin/sh
for arg; do pid=$arg; done
case "$pid" in ""|*[!0-9]*) exit 1 ;; esac
kill -0 "$pid" 2>/dev/null || exit 1
exec cat "$MOSHI_TEST_SCRATCH/argv-$pid"
`, { mode: 0o755 });
  }
  const ssh = join(bin, "ssh");
  writeFileSync(ssh, `#!/bin/sh\nfor last; do :; done\nHOME='${home}'; PATH='${bin}':/sbin:/usr/bin:/bin:/usr/sbin:"$PATH"; MOSHI_TEST_SCRATCH='${dir}'; LC_ALL=C; export HOME PATH MOSHI_TEST_SCRATCH LC_ALL\nexec /bin/sh -c "$last"\n`);
  for (const file of ["uname", "getconf", "ssh"]) chmodSync(join(bin, file), 0o755);
  const runner = new KeychainSshRunner(askpass, ssh);
  const uploads: string[] = [];
  const transport: RemoteDaemonTransport = {
    run: (h, argv, options) => runner.run(h, argv, options),
    uploadFile: async (h, local, remote, options) => {
      uploads.push(remote);
      await runner.uploadFile(h, local, remote, options);
    },
  };

  const build = async (version: string, sourceHash?: string, buildTag = sourceHash ?? "legacy"): Promise<RemoteDaemonArtifacts> => {
    const out = join(dir, `build-${version}-${buildTag}`);
    const stage = join(dir, `stage-${version}-${buildTag}`);
    const nodeDir = `node-v${NODE_VERSION}-linux-x64`;
    mkdirSync(join(stage, "node", nodeDir, "bin"), { recursive: true });
    const nodeExe = join(stage, "node", nodeDir, "bin", "node");
    // The uploaded "Node": reports the pinned version, loads node-pty, and runs the daemon on
    // this machine's real Node.
    writeFileSync(
      nodeExe,
      `#!/bin/sh\ncase "$1" in --version) echo v${NODE_VERSION}; exit 0 ;; -e) echo pty-ok; exit 0 ;; esac\nexec '${process.execPath}' "$@"\n`,
    );
    chmodSync(nodeExe, 0o755);
    const daemon = join(stage, "daemon");
    mkdirSync(join(daemon, "node_modules", "node-pty", "build", "Release"), { recursive: true });
    writeFileSync(join(daemon, "daemon-entry.js"), `${FAKE_DAEMON}\n// build ${buildTag}\n`);
    writeFileSync(join(daemon, "moshi-pane.js"), "");
    writeFileSync(join(daemon, "package.json"), '{ "type": "module" }\n');
    writeFileSync(join(daemon, "node_modules", "node-pty", "package.json"), "{}\n");
    writeFileSync(join(daemon, "node_modules", "node-pty", "build", "Release", "pty.node"), "fake");
    mkdirSync(out, { recursive: true });
    const nodeFile = `node-v${NODE_VERSION}-linux-x64.tar.gz`;
    const daemonFile = `moshi-daemon-${version}-linux-x64.tar.gz`;
    await Promise.all([
      archive(nodeFile, join(stage, "node"), join(out, nodeFile)),
      archive(`${daemonFile}:${buildTag}`, daemon, join(out, daemonFile)),
    ]);
    const describe = (file: string) => ({ file, sha256: sha256(join(out, file)), size: statSync(join(out, file)).size });
    const manifest = {
      schema: 1,
      version,
      ...(sourceHash ? { sourceHash, buildMode: "release" } : {}),
      protocolVersion: 1,
      glibcFloor: "2.28",
      nodeVersion: NODE_VERSION,
      targets: {
        "linux-x64": {
          daemon: describe(daemonFile),
          node: { ...describe(nodeFile), dirName: nodeDir, executableSha256: sha256(nodeExe) },
        },
      },
    };
    writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest));
    return RemoteDaemonArtifacts.load(out);
  };

  return {
    scratch: dir,
    home,
    runner,
    uploads,
    transport,
    build,
    root: join(home, ".moshi", "daemon"),
    installer: (artifacts, options = {}) =>
      new RemoteDaemonInstaller({ transport, artifacts, sleep: async () => undefined, startTimeoutSeconds: 10, ...options }),
  };
}

describe("parsers", () => {
  it("opts only safe daemon census and token scripts into transport retries", async () => {
    const calls: boolean[] = [];
    const installer = new RemoteDaemonInstaller({
      artifacts: {} as RemoteDaemonArtifacts,
      transport: {
        uploadFile: async () => { throw new Error("unexpected upload"); },
        run: async (_host, _argv, options) => {
          calls.push(options?.retryableRead === true);
          return { stdout: "MOSHI_RD root /remote\nMOSHI_RD token private\nMOSHI_RD done\n", stderr: "", exitCode: 0 };
        },
      },
    });
    expect(await installer.endpoints(host, "dev")).toEqual([]);
    expect(await installer.readToken(host, "dev", "moshi-v1-test")).toBe("private");
    await installer.cleanup(host, "dev");
    expect(calls).toEqual([true, true, false]);
  });

  it("reads glibc and musl from getconf or ldd output", () => {
    expect(parseGlibcVersion("glibc 2.39")).toMatchObject({ kind: "glibc", version: "2.39" });
    expect(parseGlibcVersion("ldd (Ubuntu GLIBC 2.35-0ubuntu3.8) 2.35")).toMatchObject({ kind: "glibc", version: "2.35" });
    expect(parseGlibcVersion("ldd (GNU libc) 2.17")).toMatchObject({ kind: "glibc", version: "2.17" });
    expect(parseGlibcVersion("musl libc (x86_64)")).toMatchObject({ kind: "musl" });
    expect(parseGlibcVersion("")).toMatchObject({ kind: "unknown", version: null });
  });

  it("maps uname -m to the build targets", () => {
    expect(archFromMachine("x86_64")).toBe("x64");
    expect(archFromMachine("aarch64")).toBe("arm64");
    expect(archFromMachine("armv7l")).toBeNull();
  });

  it("keeps only MOSHI_RD lines, so rc-file chatter on stdout is ignored", () => {
    expect(parseScriptOutput("Welcome!\nMOSHI_RD arch x86_64\r\nMOSHI_RD done\nMOSHI_RDX no\n")).toEqual([
      { key: "arch", values: ["x86_64"], rest: "x86_64" },
      { key: "done", values: [], rest: "" },
    ]);
  });

  it("turns a script's error line into a coded error", () => {
    expect(() => parseProbe("MOSHI_RD error bad-root install root must be absolute\n")).toThrow(RemoteDaemonError);
    expect(() => parseProbe("MOSHI_RD os Linux\n")).toThrow(/did not finish/u);
  });

  it("rejects a manifest with unsafe file names or versions", () => {
    const target = {
      daemon: { file: "../x.tar.gz", sha256: "a".repeat(64), size: 1 },
      node: { file: "n.tar.gz", sha256: "a".repeat(64), size: 1, dirName: "n", executableSha256: "a".repeat(64) },
    };
    const manifest = { schema: 1, version: "1.0.0", protocolVersion: 1, glibcFloor: "2.28", nodeVersion: "24.22.3", targets: { "linux-x64": target } };
    expect(() => parseRemoteDaemonManifest(JSON.stringify(manifest))).toThrow(/invalid/u);
    target.daemon.file = "d.tar.gz";
    expect(() => parseRemoteDaemonManifest(JSON.stringify({ ...manifest, version: "1.0/../x" }))).toThrow(/invalid/u);
    expect(parseRemoteDaemonManifest(JSON.stringify(manifest)).version).toBe("1.0.0");
  });
});

// Each step runs real sh scripts through a stand-in ssh; a few take seconds on a busy machine.
describe.concurrent("RemoteDaemonInstaller", { timeout: 30_000 }, () => {
  it("only reports Antigravity from specific evidence, never a Gemini skills directory", async (context) => {
    const f = fixture(context);
    const probe = async () => (await execute("/bin/sh", ["-c", PROBE_READONLY_SCRIPT, "probe", f.root], {
      env: { HOME: f.home, PATH: join(f.scratch, "bin") + ":/usr/bin:/bin" }, encoding: "utf8",
    })).stdout;
    mkdirSync(join(f.home, ".gemini/config/skills"), { recursive: true });
    expect(await probe()).not.toContain("MOSHI_RD agent agy");
    writeFileSync(join(f.home, ".gemini/config/mcp_config.json"), "{}");
    expect(await probe()).toContain("MOSHI_RD agent agy");
  });

  it("preflights a missing root and a running installation without writing or changing permissions", async (context) => {
    const f = fixture(context);
    const installer = f.installer(await f.build("1.0.0"));
    mkdirSync(join(f.home, ".claude"));
    const codex = join(f.scratch, "bin", "codex");
    writeFileSync(codex, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    expect(PROBE_READONLY_SCRIPT).not.toMatch(/\b(mkdir|chmod|touch|rm|mv)\b/u);
    const initial = await installer.probeReadOnly(host);
    expect(initial).toMatchObject({
      os: "Linux", arch: "x64", libc: { kind: "glibc", version: "2.39" }, home: f.home, root: f.root,
      claudeDetected: true, codexDetected: true, supported: true, daemonEngine: "node", installedVersions: [], runningDaemons: [],
    });
    expect(readdirSync(f.home)).toEqual([".claude"]);
    expect(f.uploads).toEqual([]);

    const { start } = await installer.ensure(host, "probe-profile");
    const snapshot = () => [f.root, ...findFiles(f.root, () => true).sort()].map((file) => {
      const stat = statSync(file);
      return [file, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs];
    });
    const before = snapshot();
    expect(await installer.probeReadOnly(host)).toMatchObject({
      installedVersions: ["1.0.0"], runningDaemons: [{ profile: "probe-profile", endpointName: "moshi-v1-1.0.0", pid: start.ready.pid }],
    });
    expect(snapshot()).toEqual(before);
    await installer.stop(host, "probe-profile");
  });

  it("passes relay-only and no-restore at the end of the Node and Rust launch commands", async (context) => {
    const f = fixture(context);
    const installer = f.installer(await f.build("1.0.0"));
    const { start } = await installer.ensure(host, "node-relay", "node", { relayOnly: true });
    expect(start.ready).toMatchObject({ launchFlags: ["--relay-only", "--no-restore"] });
    await installer.stop(host, "node-relay");

    const dir = join(f.root, "versions", "rust-fake");
    mkdirSync(dir);
    writeFileSync(join(dir, ".install-complete"), "verified\n");
    writeFileSync(join(dir, ".engine"), "rust\n");
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }\n');
    const fakeEntry = join(dir, "daemon-entry.js");
    writeFileSync(fakeEntry, FAKE_DAEMON);
    writeFileSync(join(dir, "moshi-daemon"), `#!/bin/sh\n[ "$1" = daemon ] || exit 2\nexec '${process.execPath}' '${fakeEntry}' "$@"\n`, { mode: 0o755 });
    const result = await f.runner.run(host, ["sh", "-c", START_SCRIPT, "moshi-remote-daemon", f.root,
      "test-token", "rust-fake", "rust-relay", "moshi-v1-rust-fake", "10", "1.0.0", "--relay-only"]);
    const started = parseScriptOutput(result.stdout).find(({ key }) => key === "started");
    expect(started, result.stdout).toBeDefined();
    expect(JSON.parse(started!.rest)).toMatchObject({ launchFlags: ["--relay-only", "--no-restore"] });
    await installer.stop(host, "rust-relay", "rust-fake");
  });

  it("probes the host and creates only the install root", async (context) => {
    const f = fixture(context);
    const installer = f.installer(await f.build("1.0.0"));
    const probe = await installer.probe(host);
    expect(probe).toMatchObject({
      os: "Linux",
      arch: "x64",
      libc: { kind: "glibc", version: "2.39" },
      root: f.root,
      writable: true,
      exec: true,
      installedVersions: [],
    });
    expect(probe.freeKb).toBeGreaterThan(0);
    expect(probe.tools).toEqual(expect.arrayContaining(["tar", "gzip", "sha256"]));
    expect(installer.unsupportedReason(probe)).toBeNull();
    expect(readdirSync(join(f.home, ".moshi"))).toEqual(["daemon"]);
    expect(readdirSync(f.root)).toEqual(["staging"]);
    expect(readdirSync(join(f.root, "staging"))).toEqual([]);
  });

  it("refuses hosts it cannot serve, with the reason", async (context) => {
    const cases: [Parameters<typeof fixture>[1], string][] = [
      [{ os: "Darwin" }, "unsupported-os"],
      [{ os: "FreeBSD" }, "unsupported-os"],
      [{ machine: "armv7l" }, "unsupported-arch"],
      [{ machine: "aarch64" }, "unsupported-arch"], // this build has only linux-x64
      [{ libc: "glibc 2.17" }, "glibc-too-old"],
    ];
    const checks = await Promise.allSettled(cases.map(async ([facts, code]) => {
      const f = fixture(context, facts);
      const installer = f.installer(await f.build("1.0.0"));
      await expect(installer.install(host)).rejects.toMatchObject({ code });
      if (facts?.os === "Darwin") {
        expect(await installer.probeReadOnly(host)).toMatchObject({
          supported: false, unsupportedReason: "This Moshi build has no remote daemon for macOS (darwin-x64)",
        });
      }
      expect(f.uploads).toEqual([]);
    }));
    for (const check of checks) if (check.status === "rejected") throw check.reason;
    const f = fixture(context);
    const installer = f.installer(await f.build("1.0.0"));
    const probe = await installer.probe(host);
    expect(installer.unsupportedReason({ ...probe, libc: { kind: "musl", version: "1.2", raw: "musl" } })?.code).toBe("unsupported-libc");
    expect(installer.unsupportedReason({ ...probe, exec: false })?.code).toBe("noexec");
    expect(installer.unsupportedReason({ ...probe, tools: ["tar", "gzip"] })?.code).toBe("missing-tool");
  });

  it.for([
    { machine: "arm64", arch: "arm64", target: "darwin-arm64" },
    { machine: "x86_64", arch: "x64", target: "darwin-x64" },
  ] as const)("manages the Rust-only $target daemon with the default Node preference", async ({ machine, arch, target }, context) => {
    const f = fixture(context, { os: "Darwin", machine });
    writeFileSync(join(f.scratch, "bin", "busctl"), "#!/bin/sh\necho 'b true'\n", { mode: 0o755 });
    const artifacts = await buildDarwinDaemon(f.scratch, target);
    const { installId } = artifacts.target(target, "rust");
    const installer = f.installer(artifacts);
    expect(installer.engine).toBe("node");
    expect(await installer.probeReadOnly(host)).toMatchObject({
      os: "Darwin", arch, libc: { raw: "darwin" }, supported: true, daemonEngine: "rust",
    });
    expect(existsSync(f.root)).toBe(false);
    const probe = await installer.probe(host);
    expect(probe).toMatchObject({ os: "Darwin", arch, libc: { raw: "darwin" }, killUserProcesses: "unset", linger: false });
    expect(installer.unsupportedReason(probe)).toBeNull();
    const otherArch = arch === "arm64" ? "x64" : "arm64";
    expect(installer.unsupportedReason({ ...probe, arch: otherArch })).toMatchObject({
      code: "unsupported-arch", message: `This Moshi build has no darwin-${otherArch} rust daemon`,
    });

    const profile = "moshi-hub";
    const { installation, start } = await installer.ensure(host, profile);
    const endpointName = `moshi-v1-${installId}`;
    const bridge = { kind: "rust", executable: join(f.root, "versions", installId, "moshi-daemon") };
    expect(installation).toMatchObject({ target, engine: "rust", installId, endpointName, bridge, uploaded: { runtime: false, daemon: true } });
    expect(start).toMatchObject({ status: "started", ready: { daemonVersion: installId } });
    const { pid } = start.ready;
    expect((await installer.ensure(host, profile, "node")).start).toMatchObject({ status: "running", ready: { pid } });
    expect(f.uploads).toEqual([expect.stringMatching(/\.daemon\.tar\.gz$/u)]);
    expect(existsSync(join(f.root, "runtimes"))).toBe(false);
    expect(await installer.probeReadOnly(host)).toMatchObject({ installedVersions: [installId], runningDaemons: [{ profile, endpointName, pid }] });
    expect(await installer.endpoints(host, profile)).toMatchObject([
      { endpointName, installId, engine: "rust", state: "live", pid, bridge, ready: start.ready },
    ]);
    expect(await installer.readToken(host, profile, endpointName, start.ready)).toBe(`token-of-${installId}-${pid}`);

    // A reused PID must only protect the proxy with the current launch nonce.
    const proxies = join(start.runtimeDir, "mcp-proxies");
    mkdirSync(proxies);
    for (const [id, launchNonce] of [["current", start.ready.launchNonce], ["previous", "old-nonce"]]) {
      writeFileSync(join(proxies, `${id}.json`), JSON.stringify({ pid, launchNonce, engine: "rust", socketPath: join(proxies, `${id}.sock`) }));
    }
    expect(await installer.cleanup(host, profile)).toEqual(["mcp-proxies/previous.json"]);
    expect(existsSync(join(proxies, "current.json"))).toBe(true);
    expect(await installer.stop(host, profile)).toEqual({ stopped: true, pid, killed: false });
    expect(await installer.endpoints(host, profile)).toEqual([]);

    // Simulate leftovers after a crash, then prune with no running process protecting this install.
    writeFileSync(join(start.runtimeDir, `${endpointName}.pid`), JSON.stringify({ pid, launchNonce: start.ready.launchNonce }));
    writeFileSync(join(start.runtimeDir, `${endpointName}.token`), "stale");
    expect((await installer.cleanup(host, profile)).sort()).toEqual(["mcp-proxies/current.json", `${endpointName}.pid`, `${endpointName}.token`]);
    mkdirSync(join(f.root, "versions", "old"));
    expect(await installer.prune(host)).toEqual({ removedVersions: ["old"], removedRuntimes: [], keptRunning: [] });
    expect((await installer.list(host)).installedVersions).toEqual([installId]);
  });

  it("never installs into the home directory or beside the hooks' files", async (context) => {
    const f = fixture(context);
    const artifacts = await f.build("1.0.0");
    for (const root of ["~/.moshi", "~/.moshi/hooks/x", "~/.moshi/state", "~"]) {
      await expect(f.installer(artifacts, { installRoot: root }).probe(host)).rejects.toMatchObject({ code: "bad-root" });
    }
    await expect(f.installer(artifacts, { installRoot: "~/a/../b" }).probe(host)).rejects.toMatchObject({ code: "bad-root" });
    expect(() => f.installer(artifacts, { installRoot: "relative/dir" })).toThrow(RemoteDaemonError);
    expect(existsSync(join(f.home, ".moshi"))).toBe(false);
  });

  it("leaves an existing root's mode alone and refuses a root that is or leads through a link", async (context) => {
    const f = fixture(context);
    const artifacts = await f.build("1.0.0");
    const shared = join(f.scratch, "shared");
    mkdirSync(shared, { mode: 0o755 });
    chmodSync(shared, 0o755);
    expect((await f.installer(artifacts, { installRoot: shared }).probe(host)).writable).toBe(true);
    expect(statSync(shared).mode & 0o777).toBe(0o755);
    expect(statSync(join(shared, "staging")).mode & 0o777).toBe(0o700);

    mkdirSync(join(f.home, ".moshi", "state"), { recursive: true });
    symlinkSync(join(f.home, ".moshi", "state"), join(f.scratch, "into-state"));
    await expect(f.installer(artifacts, { installRoot: join(f.scratch, "into-state") }).probe(host)).rejects.toMatchObject({ code: "bad-root" });
    symlinkSync(join(f.home, ".moshi"), join(f.scratch, "via"));
    await expect(f.installer(artifacts, { installRoot: join(f.scratch, "via", "state") }).probe(host)).rejects.toMatchObject({ code: "bad-root" });
    expect(readdirSync(join(f.home, ".moshi", "state"))).toEqual([]);
  });

  it("installs the runtime and the version once, then finds them installed", async (context) => {
    const f = fixture(context);
    const installer = f.installer(await f.build("1.0.0"));
    const first = await installer.install(host);
    expect(first).toMatchObject({
      root: f.root,
      target: "linux-x64",
      version: "1.0.0",
      endpointName: "moshi-v1-1.0.0",
      versionDir: `${f.root}/versions/1.0.0`,
      bridge: { kind: "node", nodePath: `${f.root}/runtimes/node-v${NODE_VERSION}-linux-x64/bin/node` },
      uploaded: { runtime: true, daemon: true },
    });
    expect(f.uploads).toHaveLength(2);
    const version = join(f.root, "versions", "1.0.0");
    expect(readFileSync(join(version, ".version"), "utf8")).toBe("1.0.0\n");
    expect(readFileSync(join(version, ".runtime-node"), "utf8")).toBe(`node-v${NODE_VERSION}-linux-x64\n`);
    expect(readFileSync(join(version, ".install-complete"), "utf8").trim()).toBe(installer["options"].artifacts.target("linux-x64").daemon.sha256);
    expect(existsSync(join(f.root, ".install-lock"))).toBe(false);
    expect(readdirSync(join(f.root, "staging"))).toEqual([]);

    const again = await installer.install(host);
    expect(again.uploaded).toEqual({ runtime: false, daemon: false });
    expect(f.uploads).toHaveLength(2);
  });

  it("refuses an upload whose sha256 differs on the host and leaves nothing half-installed", async (context) => {
    const f = fixture(context);
    const artifacts = await f.build("1.0.0");
    const corrupting: RemoteDaemonTransport = {
      run: f.transport.run,
      uploadFile: async (h, local, remote, options) => {
        await f.transport.uploadFile(h, local, remote, options);
        writeFileSync(remote, "corrupted");
      },
    };
    const installer = new RemoteDaemonInstaller({ transport: corrupting, artifacts, sleep: async () => undefined });
    await expect(installer.install(host)).rejects.toMatchObject({ code: "checksum-mismatch" });
    expect(existsSync(join(f.root, "runtimes", `node-v${NODE_VERSION}-linux-x64`))).toBe(false);
    expect(existsSync(join(f.root, ".install-lock"))).toBe(false);
    expect(readdirSync(join(f.root, "staging"))).toEqual([]);
  });

  it("waits for another client's lock, and takes over a stale one", async (context) => {
    const f = fixture(context);
    const artifacts = await f.build("1.0.0");
    mkdirSync(join(f.root, ".install-lock"), { recursive: true });
    writeFileSync(join(f.root, ".install-lock", "owner"), "other-client\n");
    let waits = 0;
    const busy = f.installer(artifacts, { lockTimeoutMs: 0, sleep: async () => void (waits += 1) });
    await expect(busy.install(host)).rejects.toMatchObject({ code: "lock-busy", message: expect.stringContaining("other-client") });
    expect(f.uploads).toEqual([]);

    const old = new Date(Date.now() - 30 * 60_000);
    utimesSync(join(f.root, ".install-lock"), old, old);
    const result = await f.installer(artifacts).install(host);
    expect(result.uploaded).toEqual({ runtime: true, daemon: true });
    expect(existsSync(join(f.root, ".install-lock"))).toBe(false);
  });

  it("keeps a lock its holder refreshes, and puts back a fresh lock it moved by mistake", async (context) => {
    const f = fixture(context);
    const artifacts = await f.build("1.0.0");
    const lock = join(f.root, ".install-lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "owner"), "slow-client\n");
    const old = new Date(Date.now() - 30 * 60_000);
    utimesSync(lock, old, old);
    // The holder's heartbeat refreshes it: no longer stale, so nobody takes it over.
    const heartbeat = await f.runner.run(host, ["sh", "-c", HEARTBEAT_SCRIPT, "x", "~/.moshi/daemon", "slow-client"]);
    expect(parseScriptOutput(heartbeat.stdout)).toEqual([{ key: "held", values: [], rest: "" }]);
    await expect(f.installer(artifacts, { lockTimeoutMs: 0 }).install(host)).rejects.toMatchObject({ code: "lock-busy" });
    const notOwner = await f.runner.run(host, ["sh", "-c", HEARTBEAT_SCRIPT, "x", "~/.moshi/daemon", "someone-else"]);
    expect(parseScriptOutput(notOwner.stdout)[0].key).toBe("lost");
    expect(readFileSync(join(lock, "owner"), "utf8")).toBe("slow-client\n");
  });

  it("starts under the install lock, so a start waits while another client installs or prunes", async (context) => {
    const f = fixture(context);
    const installer = f.installer(await f.build("1.0.0"), { lockTimeoutMs: 0 });
    const installation = await installer.install(host);
    mkdirSync(join(f.root, ".install-lock"));
    writeFileSync(join(f.root, ".install-lock", "owner"), "pruner\n");
    await expect(installer.start(host, installation, "moshi-hub")).rejects.toMatchObject({ code: "lock-busy" });
    await expect(installer.ensure(host, "moshi-hub")).rejects.toMatchObject({ code: "lock-busy" });
    expect(existsSync(join(f.root, "run", "moshi-hub"))).toBe(false);
  });

  it("refuses to stop a process that is not the daemon its pid file names (a reused pid)", async (context) => {
    const f = fixture(context);
    const installer = f.installer(await f.build("1.0.0"));
    const run = join(f.root, "run", "moshi-hub");
    mkdirSync(run, { recursive: true });
    // A live process, but no daemon-entry.js with that launch nonce.
    const other = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      if (!canInspectProcesses) writeFileSync(join(f.scratch, `argv-${other.pid}`), other.spawnargs.join(" "));
      writeFileSync(join(run, "moshi-v1-1.0.0.pid"), JSON.stringify({ pid: other.pid, startedAtMs: 1, launchNonce: "abc123" }));
      await expect(installer.stop(host, "moshi-hub")).rejects.toMatchObject({ code: "not-a-daemon" });
      expect((await installer.list(host)).daemons).toEqual([{ profile: "moshi-hub", endpointName: "moshi-v1-1.0.0", pid: other.pid, alive: false }]);
      expect(other.exitCode).toBeNull();
    } finally {
      if (other.exitCode === null && other.signalCode === null) {
        const exited = once(other, "exit");
        other.kill("SIGKILL");
        await exited;
      }
      rmSync(join(f.scratch, `argv-${other.pid}`), { force: true });
    }
  });

  it("starts the daemon detached, reports the running one on a second start, and stops it", async (context) => {
    const f = fixture(context);
    const installer = f.installer(await f.build("1.0.0"), { daemonEnv: { HOME: join(f.scratch, "daemon-home") } });
    const { installation, start } = await installer.ensure(host, "moshi-hub-dev");
    expect(start.status).toBe("started");
    expect(start.runtimeDir).toBe(`${f.root}/run/moshi-hub-dev`);
    expect(start.ready).toMatchObject({ daemonVersion: "1.0.0", protocolVersion: 1, socketPath: `${f.root}/run/moshi-hub-dev/moshi-v1-1.0.0.sock` });
    expect((start.ready as unknown as { home: string }).home).toBe(join(f.scratch, "daemon-home"));
    expect(() => process.kill(start.ready.pid, 0)).not.toThrow();
    expect(statSync(start.runtimeDir).mode & 0o777).toBe(0o700);

    const appVersionPath = join(installation.versionDir, ".app-version");
    expect(readFileSync(appVersionPath, "utf8").trim()).toBe("1.0.0");
    rmSync(appVersionPath);
    expect(await installer.endpoints(host, "moshi-hub-dev")).toMatchObject([{ appVersion: undefined }]);
    const second = await installer.start(host, installation, "moshi-hub-dev");
    expect(second).toMatchObject({ status: "running", ready: { pid: start.ready.pid } });
    expect(await installer.endpoints(host, "moshi-hub-dev")).toMatchObject([{ appVersion: "1.0.0" }]);
    expect(readdirSync(start.runtimeDir).filter((name) => name.startsWith(".launch-"))).toEqual([]);

    expect(await installer.stop(host, "moshi-hub-dev")).toMatchObject({ stopped: true, pid: start.ready.pid, killed: false });
    expect(() => process.kill(start.ready.pid, 0)).toThrow();
    expect(await installer.stop(host, "moshi-hub-dev")).toMatchObject({ stopped: false });
  });

  it("upgrades alongside: the new version starts beside the old one, which keeps running until pruned after it stops", async (context) => {
    const f = fixture(context);
    const v1 = f.installer(await f.build("1.0.0"));
    const v2 = f.installer(await f.build("1.1.0"));
    const old = await v1.ensure(host, "moshi-hub");
    const fresh = await v2.ensure(host, "moshi-hub");
    expect(fresh.installation.uploaded).toEqual({ runtime: false, daemon: true });
    expect(fresh.start.status).toBe("started");
    expect(fresh.start.ready.pid).not.toBe(old.start.ready.pid);
    expect(() => process.kill(old.start.ready.pid, 0)).not.toThrow();

    // Another profile on the same host gets its own runtime directory and daemon.
    const other = await v2.start(host, fresh.installation, "moshi-hub-dev");
    expect(other.status).toBe("started");
    expect(other.ready.pid).not.toBe(fresh.start.ready.pid);

    const listing = await v2.list(host);
    expect(listing.installedVersions.sort()).toEqual(["1.0.0", "1.1.0"]);
    expect(listing.daemons.filter((daemon) => daemon.alive).map((daemon) => `${daemon.profile}/${daemon.endpointName}`).sort()).toEqual([
      "moshi-hub-dev/moshi-v1-1.1.0",
      "moshi-hub/moshi-v1-1.0.0",
      "moshi-hub/moshi-v1-1.1.0",
    ]);

    expect(await v2.prune(host)).toEqual({ removedVersions: [], removedRuntimes: [], keptRunning: ["1.0.0"] });
    await v2.stop(host, "moshi-hub", "1.0.0");
    expect(await v2.prune(host)).toEqual({ removedVersions: ["1.0.0"], removedRuntimes: [], keptRunning: [] });
    expect(existsSync(join(f.root, "versions", "1.1.0", ".install-complete"))).toBe(true);
    expect(() => process.kill(fresh.start.ready.pid, 0)).not.toThrow();
  });

  it.for([
    ["an unstamped installed release", undefined, "b".repeat(64)],
    ["a stamped installed release", "a".repeat(64), "b".repeat(64)],
    ["different archives of the same stamped sources", "a".repeat(64), "a".repeat(64)],
  ])("uploads and selects a same-version rebuild alongside %s", async ([_label, oldHash, newHash], context) => {
    const f = fixture(context);
    const oldArtifacts = await f.build("0.9.0", oldHash, "old");
    const freshArtifacts = await f.build("0.9.0", newHash, "fresh");
    const old = f.installer(oldArtifacts);
    const fresh = f.installer(freshArtifacts);
    const previous = await old.ensure(host, "moshi-hub");
    const next = await fresh.ensure(host, "moshi-hub");
    expect(next.installation.uploaded).toEqual({ runtime: false, daemon: true });
    expect(next.installation.versionDir).not.toBe(previous.installation.versionDir);
    expect(next.installation.endpointName).not.toBe(previous.installation.endpointName);
    expect(next.start.status).toBe("started");
    expect(next.start.ready.daemonVersion).toBe(fresh.version);
    expect(next.start.ready.pid).not.toBe(previous.start.ready.pid);
    expect(() => process.kill(previous.start.ready.pid, 0)).not.toThrow();
    expect(f.uploads).toHaveLength(3);
    expect((await fresh.ensure(host, "moshi-hub")).installation.uploaded).toEqual({ runtime: false, daemon: false });
    expect((await fresh.prune(host)).keptRunning).toContain(old.version);
    await old.stop(host, "moshi-hub");
    expect((await fresh.prune(host)).removedVersions).toEqual([old.version]);
    await fresh.stop(host, "moshi-hub");
  });

  it("preserves a Rust install with unknown process evidence during a Node rollback", async (context) => {
    const f = fixture(context);
    const installer = f.installer(await f.build("1.0.0"));
    await installer.install(host);
    const profile = "moshi-hub";
    const rustId = `rust-${"f".repeat(64)}`;
    const endpointName = `moshi-v1-${rustId}`;
    const dir = join(f.root, "versions", rustId);
    const run = join(f.root, "run", profile);
    mkdirSync(dir, { recursive: true });
    mkdirSync(run, { recursive: true });
    writeFileSync(join(dir, ".engine"), "rust\n");
    writeFileSync(join(dir, ".install-complete"), "verified\n");
    const pidPath = join(run, `${endpointName}.pid`);
    writeFileSync(pidPath, "incomplete PID record");
    const identity = { engine: "rust" as const, buildId: rustId, pid: 999_999, nonce: "n", protocol: 1 };
    expect(await installer.endpoints(host, profile)).toMatchObject([{ endpointName, state: "unknown", engine: "rust", bridge: null }]);
    expect(await installer.isDead(host, profile, identity)).toBe(false);
    expect(await installer.prune(host)).toMatchObject({ removedVersions: [], keptRunning: [rustId] });
    writeFileSync(pidPath, JSON.stringify({ pid: identity.pid, launchNonce: identity.nonce }));
    expect(await installer.isDead(host, profile, identity)).toBe(true);
    expect(await installer.prune(host)).toMatchObject({ removedVersions: [rustId] });
  });

  it("prepares a version without starting it, so a running daemon of another version can be kept", async (context) => {
    const f = fixture(context);
    const v1 = f.installer(await f.build("1.0.0"), { daemonEnv: { HOME: join(f.scratch, "daemon-home") } });
    const { start } = await v1.ensure(host, "moshi-hub");
    const progress: string[] = [];
    const v2 = f.installer(await f.build("2.0.0"), { onProgress: (event) => progress.push(event.phase) });
    const prepared = await v2.prepare(host, "moshi-hub");
    expect(prepared.installation).toMatchObject({ version: "2.0.0", endpointName: "moshi-v1-2.0.0", uploaded: { runtime: false, daemon: true } });
    expect(progress).not.toContain("start");
    expect(existsSync(join(f.root, "versions", "2.0.0", ".install-complete"))).toBe(true);
    // Nothing of 2.0.0 runs; 1.0.0 still does.
    expect((await v2.endpoints(host, "moshi-hub")).map((endpoint) => endpoint.endpointName)).toEqual(["moshi-v1-1.0.0"]);
    expect(() => process.kill(start.ready.pid, 0)).not.toThrow();
    // Installed once: a second prepare uploads nothing and takes no lock.
    expect((await v2.prepare(host, "moshi-hub")).installation.uploaded).toEqual({ runtime: false, daemon: false });
    await v1.stop(host, "moshi-hub");
  });

  it("lists a profile's running daemons with their ready lines and reads a running one's token", async (context) => {
    const f = fixture(context);
    const progress: string[] = [];
    const v1 = f.installer(await f.build("1.0.0"), { onProgress: (event) => progress.push(event.phase) });
    const { start } = await v1.ensure(host, "moshi-hub");
    expect(progress).toEqual(expect.arrayContaining(["probe", "upload-runtime", "upload-daemon", "install", "start"]));
    const endpoints = await v1.endpoints(host, "moshi-hub");
    expect(endpoints).toMatchObject([{ endpointName: "moshi-v1-1.0.0", installId: "1.0.0", engine: "node", state: "live",
      ready: { pid: start.ready.pid, socketPath: start.ready.socketPath },
      bridge: { kind: "node", nodePath: `${f.root}/runtimes/node-v${NODE_VERSION}-linux-x64/bin/node` } }]);
    expect(await v1.endpoints(host, "moshi-hub-dev")).toEqual([]);
    expect(await v1.readToken(host, "moshi-hub", "moshi-v1-1.0.0")).toBe(`token-of-1.0.0-${start.ready.pid}`);
    await v1.stop(host, "moshi-hub");
    await expect(v1.readToken(host, "moshi-hub", "moshi-v1-1.0.0")).rejects.toMatchObject({ code: "not-running" });
    await expect(v1.readToken(host, "moshi-hub", "../x")).rejects.toMatchObject({ code: "bad-profile" });
  });

  it("clears what dead daemons left, and leaves running and starting ones and the history alone", async (context) => {
    const f = fixture(context);
    const v1 = f.installer(await f.build("1.0.0"));
    const { start } = await v1.ensure(host, "moshi-hub");
    const run = start.runtimeDir;
    // A crashed daemon: its pid is gone; an old log; a daemon just starting (token, no pid yet).
    writeFileSync(join(run, "moshi-v1-0.9.0.pid"), JSON.stringify({ pid: 999_999, startedAtMs: 1, launchNonce: "n" }));
    writeFileSync(join(run, "moshi-v1-0.9.0.sock"), "");
    writeFileSync(join(run, "moshi-v1-0.9.0.ready"), "MOSHI_DAEMON_READY {}\n");
    writeFileSync(join(run, "moshi-v1-0.9.0.log"), "old\n");
    const old = new Date(Date.now() - 3 * 24 * 3_600_000);
    utimesSync(join(run, "moshi-v1-0.9.0.log"), old, old);
    writeFileSync(join(run, "moshi-v1-1.2.0.token"), "starting");
    mkdirSync(join(run, "history", "d0123456789"), { recursive: true });
    const removed = await v1.cleanup(host, "moshi-hub");
    expect(removed.sort()).toEqual(["moshi-v1-0.9.0.log", "moshi-v1-0.9.0.pid", "moshi-v1-0.9.0.ready", "moshi-v1-0.9.0.sock"]);
    expect(readdirSync(run).sort()).toEqual(expect.arrayContaining(["history", "moshi-v1-1.0.0.pid", "moshi-v1-1.0.0.ready", "moshi-v1-1.0.0.token", "moshi-v1-1.2.0.token"]));
    expect(await v1.cleanup(host, "moshi-hub")).toEqual([]);
  });

  it("removes dead MCP descriptors and their stale sockets while preserving live and out-of-scope sockets", async (context) => {
    const f = fixture(context, {}, "/tmp");
    const installer = f.installer(await f.build("1.0.0"));
    const profile = "test-profile-" + "x".repeat(55);
    const run = join(f.root, "run", profile);
    const proxies = join(run, "mcp-proxies");
    mkdirSync(proxies, { recursive: true });
    const socketPath = (id: string) => resolveDaemonSocketPath(run, `mcp-proxy-${id}.sock`);
    const dead = socketPath("dead");
    const live = socketPath("live");
    const reused = socketPath("reused");
    const outside = join(f.scratch, "mcp-proxy-outside.sock");
    ensureDaemonSocketDir(dead);
    const listener = createServer();
    const reusedListener = createServer();
    context.onTestFinished(async () => {
      await Promise.all([listener, reusedListener].map((server) => new Promise<void>((done) => server.close(() => done()))));
      rmSync(dead, { force: true });
    });
    const ready = once(listener, "listening");
    listener.listen(live);
    await ready;
    const reusedReady = once(reusedListener, "listening");
    reusedListener.listen(reused);
    await reusedReady;
    const child = spawn(process.execPath, ["-e", `const net = require('node:net');
      Promise.all(process.argv.slice(1).map(path => new Promise(resolve => net.createServer().listen(path, resolve))))
        .then(() => process.stdout.write('listening'));`, dead, outside]);
    try {
      await once(child.stdout!, "data");
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      expect(existsSync(dead)).toBe(true);
      const describe = (id: string, pid: number, path: string) => writeFileSync(join(proxies, `${id}.json`), JSON.stringify({
        version: 1, pid, launchNonce: id, socketPath: path, profile, macLabel: "mac", registeredAtMs: 1, engine: "node",
      }), { mode: 0o600 });
      describe("dead", child.pid!, dead);
      describe("outside", child.pid!, outside);
      describe("live", process.pid, live);
      describe("reused", child.pid!, reused);
      expect((await installer.cleanup(host, profile)).sort()).toEqual([
        "mcp-proxies/dead.json", "mcp-proxies/outside.json", "mcp-proxies/reused.json", "mcp-proxy-dead.sock",
      ]);
      expect(readdirSync(proxies)).toEqual(["live.json"]);
      expect(existsSync(dead)).toBe(false);
      for (const path of [outside, live, reused]) expect(existsSync(path)).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
    }
  });

  it("reports a daemon that fails to start with the tail of its output", async (context) => {
    const f = fixture(context);
    const artifacts = await f.build("1.0.0");
    const installer = f.installer(artifacts);
    const installation = await installer.install(host);
    writeFileSync(join(installation.versionDir, "daemon-entry.js"), "console.error('boom: cannot start'); process.exit(3)\n");
    await expect(installer.start(host, installation, "moshi-hub")).rejects.toMatchObject({ code: "start-failed", message: expect.stringContaining("boom: cannot start") });
  });
});
