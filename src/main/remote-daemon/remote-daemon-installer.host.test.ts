// Against a real Linux host, skipped unless asked for. It installs the build from
// out/remote-daemon (scripts/remote-daemon/build-remote-daemon.mjs) into a throwaway install root,
// starts the daemon, checks it outlives the ssh connection that started it, opens a terminal
// through an ssh-forwarded unix socket with Moshi's own DaemonClient, then stops the daemon and
// removes the install root. HOME of the daemon (and so of its shells) points into the throwaway
// root, so nothing is written to the host user's home.
//
//   MOSHI_REMOTE_DAEMON_HOST=user@host            required
//   MOSHI_REMOTE_DAEMON_KEY=/path/to/private_key  optional
//   MOSHI_REMOTE_DAEMON_ROOT=/tmp/zz-moshi-remote-<random>   required, must look like that
//   MOSHI_REMOTE_DAEMON_ARTIFACTS=out/remote-daemon          optional
//   MOSHI_REMOTE_DAEMON_PORT, MOSHI_REMOTE_DAEMON_SSH        optional, for a container
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { HostRecord } from "../../shared/contracts";
import type { SshAskpassService } from "../hosts/ssh-askpass";
import { KeychainSshRunner } from "../remote";
import { DaemonClient } from "../daemon/daemon-client";
// @ts-expect-error Shared CLI manifest builder has no declaration file.
import { createBuildManifest } from "../../../scripts/remote-daemon/daemon-build-inputs.mjs";
import { RemoteDaemonArtifacts } from "./remote-daemon-artifacts";
import { RemoteDaemonInstaller } from "./remote-daemon-installer";
import { RemoteDaemonHosts } from "./remote-daemon-hosts";
import { DaemonBackend } from "../sessions/DaemonBackend";

function artifactsNodeVersion(): string {
  const manifest = JSON.parse(readFileSync(resolve(process.env.MOSHI_REMOTE_DAEMON_ARTIFACTS ?? "out/remote-daemon", "manifest.json"), "utf8")) as { nodeVersion: string };
  return manifest.nodeVersion;
}

const target = process.env.MOSHI_REMOTE_DAEMON_HOST ?? "";
const root = process.env.MOSHI_REMOTE_DAEMON_ROOT ?? "";
const port = Number(process.env.MOSHI_REMOTE_DAEMON_PORT ?? 22);
const ssh = process.env.MOSHI_REMOTE_DAEMON_SSH ?? "/usr/bin/ssh";
const wp13Smoke = process.env.MOSHI_REMOTE_DAEMON_WP13_SMOKE === "1";
const enabled = target.includes("@") && /^\/tmp\/zz-moshi-remote-[A-Za-z0-9]+$/u.test(root);

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  for (;;) {
    try {
      last = await read();
      if (done(last)) return last;
    } catch {
      // Not yet.
    }
    if (Date.now() > deadline) throw new Error(`Timed out; last value: ${JSON.stringify(last)}`);
    await new Promise((wait) => setTimeout(wait, 200));
  }
}

describe.skipIf(!enabled || wp13Smoke)("remote daemon on a real host", { timeout: 300_000 }, () => {
  const [username, address] = target.split("@");
  const host: HostRecord = {
    id: "real-host",
    displayName: address,
    address,
    sshPort: port,
    username,
    authKind: "ssh-agent",
    ...(process.env.MOSHI_REMOTE_DAEMON_KEY ? { privateKeyPath: process.env.MOSHI_REMOTE_DAEMON_KEY } : {}),
    preferredTransport: "ssh",
    createdAt: "2026-11-19T00:00:00.000Z",
    updatedAt: "2026-11-19T00:00:00.000Z",
  };
  // Short: it holds the ControlMaster socket and the forwarded daemon socket (104-byte limit).
  // Made in beforeAll: a skipped suite still runs this body.
  let local = "";
  let runner: KeychainSshRunner;
  const askpass = { environmentForHost: async () => ({}) } as unknown as SshAskpassService;
  // A ControlMaster of its own, like Moshi's runner, so closing it really ends the ssh session.
  beforeAll(() => {
    local = mkdtempSync("/tmp/zz-rd-");
    runner = new KeychainSshRunner(askpass, ssh, join(local, "cm-%C"));
  });
  const profile = "moshi-hub-a2test";
  const forwards: ChildProcess[] = [];
  const remoteHostsMade: RemoteDaemonHosts[] = [];
  let pid = 0;

  afterAll(async () => {
    // First Moshi's side, so nothing reconnects (and so redeploys) while the daemons are stopped.
    for (const remote of remoteHostsMade) remote.closeAll();
    for (const forward of forwards) forward.kill("SIGTERM");
    // Every daemon in the throwaway root, whatever version: SIGTERM by pid file, then the root.
    await runner
      .run(host, ["sh", "-c", 'for f in $(find "$1" -name "moshi-v*.pid"); do kill -TERM "$(sed -n \'s/.*"pid":\\([0-9]*\\).*/\\1/p\' "$f")" 2>/dev/null; done; sleep 1', "cleanup", root], { timeoutMs: 30_000 })
      .catch(() => undefined);
    await runner.run(host, ["rm", "-rf", "--", root], { timeoutMs: 30_000 }).catch(() => undefined);
    await runner.closeAll();
    rmSync(local, { recursive: true, force: true });
  });

  it("probes, installs, starts, survives the ssh session, serves a terminal, upgrades in place", async () => {
    const artifacts = await RemoteDaemonArtifacts.load(resolve(process.env.MOSHI_REMOTE_DAEMON_ARTIFACTS ?? "out/remote-daemon"));
    const installer = new RemoteDaemonInstaller({
      transport: runner,
      artifacts,
      installRoot: root,
      daemonEnv: { HOME: `${root}/home`, SHELL: "/bin/bash" },
    });

    const probe = await installer.probe(host);
    console.log("probe", JSON.stringify(probe));
    expect(installer.unsupportedReason(probe)).toBeNull();

    let started = Date.now();
    const installation = await installer.install(host, probe);
    console.log("install", Date.now() - started, "ms", JSON.stringify(installation));
    expect(installation.uploaded).toEqual({ runtime: true, daemon: true });
    started = Date.now();
    expect((await installer.install(host)).uploaded).toEqual({ runtime: false, daemon: false });
    console.log("second install", Date.now() - started, "ms");

    const start = await installer.start(host, installation, profile);
    console.log("start", JSON.stringify(start));
    expect(start.status).toBe("started");
    pid = start.ready.pid;

    // End the ssh master that started it; the daemon must stay.
    await runner.closeAll();
    const after = await runner.run(host, ["sh", "-c", 'ps -o pid=,ppid=,sid=,args= -p "$1"; ls -l "$2"', "check", String(pid), start.ready.socketPath]);
    console.log("after ssh closed:\n" + after.stdout);
    expect(after.stdout).toContain("daemon-entry.js");
    expect((await installer.start(host, installation, profile)).status).toBe("running");

    // A terminal through an ssh-forwarded unix socket: both of DaemonClient's connections share it.
    const connect = async (ready: { socketPath: string; tokenPath: string }, name: string): Promise<DaemonClient> => {
      const socket = join(local, `${name}.sock`);
      const tokenCopy = join(local, `${name}.token`);
      rmSync(tokenCopy, { force: true });
      await runner.downloadFile(host, ready.tokenPath, tokenCopy);
      const forward = spawn(ssh, [
        "-N", "-p", String(port), "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "StreamLocalBindUnlink=yes",
        ...(host.privateKeyPath ? ["-i", host.privateKeyPath] : []),
        "-L", `${socket}:${ready.socketPath}`, `${username}@${address}`,
      ], { stdio: "ignore" });
      forwards.push(forward);
      await until(async () => existsSync(socket), Boolean);
      const client = new DaemonClient({ socketPath: socket, tokenPath: tokenCopy });
      await until(() => client.connect(), Boolean);
      return client;
    };
    const client = await connect(start.ready, "v1");
    expect(client.daemon).toMatchObject({ pid, daemonVersion: installation.version });
    const terminal = await client.request("create", { id: "a2", cols: 100, rows: 30, cwd: `${root}/home` });
    await client.request("sendText", { id: "a2", text: "echo remote-$((40+2)) $(uname -m)\r" });
    const captured = await until(() => client.request("capture", { id: "a2" }), (value) => /^remote-42 /mu.test(value.text));
    console.log("terminal", terminal.pid, JSON.stringify(captured.text.trim().split("\n").slice(-3)));
    // Leave with the terminal running, as a Moshi that quits does.
    client.disconnect();
    await new Promise((wait) => setTimeout(wait, 1_000));

    // Upgrade beside it: a second version (the same tarballs under another version, as the
    // daemon takes its version from its arguments) starts while the first keeps its terminal.
    const upgradeDir = join(local, "upgrade");
    mkdirSync(upgradeDir);
    const raw = JSON.parse(readFileSync(join(artifacts.directory, "manifest.json"), "utf8"));
    const version = `${raw.version}.next`;
    const upgrade = raw.schema === 1 ? { ...raw, version } : createBuildManifest({ ...raw, version,
      pin: { version: raw.nodeVersion, glibcFloor: raw.glibcFloor }, epoch: raw.sourceDateEpoch });
    writeFileSync(join(upgradeDir, "manifest.json"), JSON.stringify(upgrade));
    for (const target of Object.values(artifacts.manifest.targets)) {
      for (const files of Object.values(target)) {
        for (const file of [files.daemon, files.runtime].filter((entry) => entry !== undefined)) {
          symlinkSync(join(artifacts.directory, file.file), join(upgradeDir, file.file));
        }
      }
    }
    const upgrader = new RemoteDaemonInstaller({
      transport: runner,
      artifacts: await RemoteDaemonArtifacts.load(upgradeDir),
      installRoot: root,
      daemonEnv: { HOME: `${root}/home`, SHELL: "/bin/bash" },
    });
    const next = await upgrader.ensure(host, profile);
    console.log("upgrade", JSON.stringify(next.installation.uploaded), JSON.stringify(next.start.ready));
    expect(next.installation.uploaded).toEqual({ runtime: false, daemon: true });
    expect(next.start.status).toBe("started");
    expect(next.start.ready.pid).not.toBe(pid);
    const listing = await installer.list(host);
    console.log("list", JSON.stringify(listing));
    expect(listing.daemons.filter((daemon) => daemon.alive).map((daemon) => daemon.endpointName).sort()).toEqual(
      [installation.endpointName, next.installation.endpointName].sort(),
    );
    expect(await upgrader.prune(host)).toMatchObject({ removedVersions: [], keptRunning: [installation.version] });

    // The old daemon's terminal still has its output; once that terminal ends, the old daemon
    // (no terminals, no clients) exits on its own.
    const again = await connect(start.ready, "v1b");
    expect((await again.request("capture", { id: "a2" })).text).toMatch(/^remote-42 /mu);
    await again.request("kill", { id: "a2" });
    again.disconnect();
    const gone = await until(
      async () => (await runner.run(host, ["sh", "-c", 'kill -0 "$1" 2>/dev/null && echo alive || echo gone', "check", String(pid)])).stdout.trim(),
      (state) => state === "gone",
    );
    console.log("old daemon after its last terminal:", gone);
    const pruned = await upgrader.prune(host);
    console.log("prune", JSON.stringify(pruned));
    expect(pruned).toMatchObject({ removedVersions: [installation.version], keptRunning: [] });

    const stopped = await upgrader.stop(host, profile);
    console.log("stop", JSON.stringify(stopped));
    expect(stopped).toMatchObject({ stopped: true, pid: next.start.ready.pid });
    expect((await upgrader.list(host)).daemons.filter((daemon) => daemon.alive)).toEqual([]);
  });

  it("serves a full remote session through the app's path: forwarded socket, hooks, reconnect, bridge", async () => {
    const appRoot = `${root}/app`;
    const remoteEnv = { HOME: `${appRoot}/home`, SHELL: "/bin/bash" };
    const notices: string[] = [];
    let deployed = 0;
    const hostsWith = (forwarding: "auto" | "bridge") => {
      const hosts: RemoteDaemonHosts = new RemoteDaemonHosts({
        transport: runner,
        artifactsDir: resolve(process.env.MOSHI_REMOTE_DAEMON_ARTIFACTS ?? "out/remote-daemon"),
        profile,
        localDir: local,
        localUser: "nobody-here",
        installRoot: appRoot,
        daemonEnv: remoteEnv,
        forwarding,
        hasDaemonSessions: () => false,
        onChange: (hostId) => {
          const notice = hosts.notice(hostId);
          if (notice && notices.at(-1) !== notice) notices.push(notice);
        },
        onDeployed: () => {
          deployed += 1;
        },
      });
      remoteHostsMade.push(hosts);
      return hosts;
    };
    const daemonHost: HostRecord = { ...host, sessionKeeper: "daemon" };
    const remote = hostsWith("auto");
    const backend = new DaemonBackend({} as never, { remote, localUser: "nobody-here" });

    let started = Date.now();
    expect(await backend.listSessions(daemonHost)).toEqual([]);
    await until(async () => deployed, (count) => count > 0, 120_000);
    console.log("deploy", Date.now() - started, "ms; notices:", JSON.stringify(notices.filter((_, i) => i % 10 === 0 || i === notices.length - 1)));
    expect(notices.some((notice) => notice.startsWith("正在上传 Node 运行时"))).toBe(true);
    expect(remote.forwarding(daemonHost.id)).toBe("master");

    await backend.createSession(daemonHost, { hostId: daemonHost.id, name: "a3" });
    const [pane] = await backend.panes(daemonHost);
    const client = remote.client(daemonHost);
    await client.request("sendText", { id: pane.paneId, text: 'echo "a3-$((6*7)) node=$MOSHI_NODE"\r' });
    const text = await until(() => backend.capture(daemonHost, pane.paneId), (value) => /^a3-42 /mu.test(value));
    const line = text.split("\n").find((row) => row.startsWith("a3-42"))!;
    console.log("terminal:", line);
    const arch = /aarch64|arm64/u.test((await runner.run(host, ["uname", "-m"])).stdout) ? "arm64" : "x64";
    expect(line).toBe(`a3-42 node=${appRoot}/runtimes/node-v${artifactsNodeVersion()}-linux-${arch}/bin/node`);
    await client.request("sendText", { id: pane.paneId, text: `echo '{"prompt":"hi"}' | "$MOSHI_NODE" "$MOSHI_PANE_TOOL" hook claude UserPromptSubmit $$ && echo hook-ok\r` });
    await until(() => backend.capture(daemonHost, pane.paneId), (value) => /^hook-ok$/mu.test(value));
    const hooked = await until(() => backend.panes(daemonHost), (rows) => rows[0]?.agent === "claude");
    expect(hooked[0]).toMatchObject({ agent: "claude", state: "working" });

    // closeHost ends the ssh master and with it the forward; the manager comes back by itself.
    const reconnected = new Promise<void>((done) => client.onReconnected(done));
    started = Date.now();
    await runner.closeHost(daemonHost);
    await reconnected;
    console.log("reconnected after closeHost in", Date.now() - started, "ms");
    await client.request("sendText", { id: pane.paneId, text: "echo after-$((1+1))\r" });
    await until(() => backend.capture(daemonHost, pane.paneId), (value) => /^after-2$/mu.test(value));

    // The bridge path reaches the same daemon and terminal.
    remote.close(daemonHost.id);
    const bridged = hostsWith("bridge");
    const viaBridge = new DaemonBackend({} as never, { remote: bridged, localUser: "nobody-here" });
    const before = deployed;
    await viaBridge.listSessions(daemonHost);
    await until(async () => deployed, (count) => count > before, 60_000);
    expect(bridged.forwarding(daemonHost.id)).toBe("bridge");
    expect((await viaBridge.listSessions(daemonHost)).map((session) => session.name)).toEqual(["a3"]);
    expect(await viaBridge.capture(daemonHost, pane.paneId)).toMatch(/^after-2$/mu);
    await viaBridge.killSession(daemonHost, "a3");
    bridged.closeAll();
  });
});

// Run against a disposable Linux sshd with AllowStreamLocalForwarding=no and no Node on PATH.
// Set MOSHI_REMOTE_DAEMON_WP13_SMOKE=1. The SSH executable and port may be overridden for a container.
it.skipIf(!wp13Smoke)("installs and upgrades Rust without Node, bridges a PTY, and switches back to the busy Node endpoint over SSH", async () => {
  if (!enabled) throw new Error("Set MOSHI_REMOTE_DAEMON_HOST and a disposable MOSHI_REMOTE_DAEMON_ROOT for the WP-13 smoke test");
  const [username, address] = target.split("@");
  const host = { id: "wp13", username, address, sshPort: port,
    authKind: "ssh-agent", privateKeyPath: process.env.MOSHI_REMOTE_DAEMON_KEY } as HostRecord;
  const local = mkdtempSync("/tmp/zz-wp13-");
  // No ControlPath: commands, uploads and bridges run through standalone SSH sessions.
  const runner = new KeychainSshRunner({ environmentForHost: async () => ({}) } as unknown as SshAskpassService, ssh);
  const artifactsDir = resolve(process.env.MOSHI_REMOTE_DAEMON_ARTIFACTS ?? "out/remote-daemon");
  const uploads = vi.spyOn(runner, "uploadFile");
  const bytesUploadedSince = (start: number) => uploads.mock.calls.slice(start)
    .reduce((bytes, [, file]) => bytes + statSync(file).size, 0);
  const stream = vi.spyOn(runner, "spawnStream");
  const profile = "wp13";
  const home = `${root}/home`;
  const rustOnly = new RemoteDaemonHosts({ transport: runner, artifactsDir, profile: `${profile}-clean`, localDir: local,
    localUser: undefined, installRoot: `${root}/clean`, daemonEnv: { HOME: home, SHELL: "/bin/sh" },
    hasDaemonSessions: () => false, onChange: () => undefined });
  const app = new RemoteDaemonHosts({ transport: runner, artifactsDir, profile, localDir: local,
    localUser: undefined, installRoot: `${root}/mixed`, daemonEnv: { HOME: home, SHELL: "/bin/sh" },
    hasDaemonSessions: () => false, onChange: () => undefined });
  const create = (id: string) => ({ id, cols: 100, rows: 30, cwd: home });

  try {
    await runner.run(host, ["sh", "-ec", '! command -v node; mkdir -p "$1"', "wp13", home]);
    vi.stubEnv("MOSHI_REMOTE_DAEMON_ENGINE", "rust");
    const clean = rustOnly.client(host);
    await clean.start();
    const rustIdle = (await clean.listDaemonDiagnostics())[0];
    const memory = async (label: string, pid = rustIdle.pid) => {
      const result = await runner.run(host, ["sh", "-ec",
        'grep -E "^Vm(HWM|RSS):" "/proc/$1/status"; grep "^Pss:" "/proc/$1/smaps_rollup"', "memory", String(pid)]);
      console.log(label, result.stdout.trim().replace(/\s+/gu, " "));
    };
    await memory("Rust idle");
    const cleanTerminal = await clean.createTerminal(create("clean-rust"));
    expect(cleanTerminal.daemonVersion).toMatch(/^rust-[a-f0-9]{64}$/u);
    expect(uploads.mock.calls.map(([, , path]) => path)).toEqual([expect.stringMatching(/\.daemon\.tar\.gz$/u)]);
    expect(rustOnly.forwarding(host.id)).toBe("bridge");
    console.log("Rust first install uploaded bytes:", bytesUploadedSince(0));
    expect(stream.mock.calls.some(([, argv]) => argv[0].endsWith("/moshi-daemon") && argv[1] === "bridge")).toBe(true);
    await clean.request("sendText", { id: cleanTerminal.id, text: "echo wp13-$((40+2))\r" });
    await until(() => clean.request("capture", { id: cleanTerminal.id }), (value) => value.text.includes("wp13-42"));
    const registry = await runner.run(host, ["sh", "-ec", 'cat "$1"/.moshi/daemons/*', "registry", home]);
    // Hooks start the daemon through a name that stays when an upgrade replaces the binary.
    expect(registry.stdout.trim().split("\n")).toEqual([
      expect.stringMatching(/\/moshi-pane-bin$/u), expect.stringMatching(/\/moshi-pane\.shim$/u),
      expect.stringMatching(/\.sock$/u), expect.stringMatching(/\.token$/u),
    ]);
    const fill = async (id: string) => {
      await clean.request("sendText", { id, text: `awk 'BEGIN { for (i=0;i<10500;i++) printf "wp13-scroll %05d %080d\\n", i, i }'; echo fill-complete-42\r` });
      await until(() => clean.request("capture", { id }), ({ text }) => /^fill-complete-42$/mu.test(text));
      const { text } = await clean.request("capture", { id, historyLines: 1000 });
      expect(Buffer.byteLength(text)).toBeGreaterThan(32 * 1024);
      expect(text).toMatch(/^wp13-scroll 10499 0+10499\nfill-complete-42$/mu);
      return Buffer.byteLength(text);
    };
    console.log("Rust capture over SSH bridge bytes:", await fill(cleanTerminal.id));
    await memory("Rust 1 full-scrollback PTY");
    for (let i = 1; i < 6; i++) await clean.createTerminal(create(`full-${i}`));
    await Promise.all(Array.from({ length: 5 }, (_, i) => fill(`full-${i + 1}`)));
    await memory("Rust 6 full-scrollback PTYs");
    const artifacts = await RemoteDaemonArtifacts.load(artifactsDir);
    const arch = await runner.run(host, ["uname", "-m"]);
    const linuxTarget = /aarch64/u.test(arch.stdout) ? "linux-arm64" : "linux-x64";
    const cleanInstall = { transport: runner, engine: "rust" as const, installRoot: `${root}/clean`, daemonEnv: { HOME: home, SHELL: "/bin/sh" } };
    const installer = new RemoteDaemonInstaller({ ...cleanInstall, artifacts });
    const beforeReuse = uploads.mock.calls.length;
    expect((await installer.install(host)).uploaded).toEqual({ daemon: false, runtime: false });
    console.log("Rust reuse uploaded bytes:", bytesUploadedSince(beforeReuse));

    // The same verified payload with the next manifest version exercises a new install ID.
    const upgradeDir = join(local, "rust-upgrade");
    mkdirSync(upgradeDir);
    const { version, protocolVersion, targets } = artifacts.manifest;
    const rustFiles = targets[linuxTarget].rust!;
    const nextVersion = version.includes("-") ? `${version}.1` : version.replace(/\d+$/u, (patch) => String(Number(patch) + 1));
    const upgradedManifest = createBuildManifest({ version: nextVersion,
      release: false, protocolVersion, epoch: 0, targets: { [linuxTarget]: { rust: rustFiles } } });
    writeFileSync(join(upgradeDir, "manifest.json"), JSON.stringify(upgradedManifest));
    symlinkSync(join(artifactsDir, rustFiles.daemon.file), join(upgradeDir, rustFiles.daemon.file));
    const upgrader = new RemoteDaemonInstaller({ ...cleanInstall, artifacts: await RemoteDaemonArtifacts.load(upgradeDir) });
    const beforeUpgrade = uploads.mock.calls.length;
    const upgraded = await upgrader.ensure(host, `${profile}-clean`);
    expect(upgraded.installation.uploaded).toEqual({ daemon: true, runtime: false });
    expect(upgraded.start.ready.daemonVersion).not.toBe(cleanTerminal.daemonVersion);
    expect((await upgrader.endpoints(host, `${profile}-clean`)).map(({ appVersion }) => appVersion).sort())
      .toEqual([version, upgradedManifest.version].sort());
    expect(bytesUploadedSince(beforeUpgrade)).toBe(rustFiles.daemon.size);
    console.log("Rust upgrade uploaded bytes:", bytesUploadedSince(beforeUpgrade));
    await upgrader.stop(host, `${profile}-clean`);
    await clean.shutdownDaemons({ killTerminals: true });

    expect(targets[linuxTarget]?.node).toBeDefined();
    vi.stubEnv("MOSHI_REMOTE_DAEMON_ENGINE", "node");
    const node = app.client(host);
    const beforeNode = uploads.mock.calls.length;
    const original = await node.createTerminal(create("old-node"));
    expect(original.daemonVersion).toMatch(/^node-[a-f0-9]{64}$/u);
    console.log("Node first install uploaded bytes:", bytesUploadedSince(beforeNode));
    await memory("Node 1 PTY", (await node.listDaemonDiagnostics())[0].pid);
    app.closeAll();

    vi.stubEnv("MOSHI_REMOTE_DAEMON_ENGINE", "rust");
    const mixed = app.client(host);
    const rust = await mixed.createTerminal(create("new-rust"));
    expect(rust.daemonVersion).toMatch(/^rust-[a-f0-9]{64}$/u);
    expect((await mixed.listTerminals()).find(({ id }) => id === original.id)?.pid).toBe(original.pid);
    expect(stream.mock.calls.some(([, argv]) => argv[0].endsWith("/bin/node") && argv[1] === "-e")).toBe(true);
    await runner.closeAll(); // Drop both engines' live SSH exec channels without killing their daemons.
    await until(() => mixed.listTerminals(), (list) => list.some(({ id, pid }) => id === rust.id && pid === rust.pid)
      && list.some(({ id, pid }) => id === original.id && pid === original.pid));
    app.closeAll();

    vi.stubEnv("MOSHI_REMOTE_DAEMON_ENGINE", "node");
    const rolledBack = app.client(host);
    const beforeRollback = uploads.mock.calls.length;
    expect((await rolledBack.createTerminal(create("rollback"))).daemonVersion).toBe(original.daemonVersion);
    expect(bytesUploadedSince(beforeRollback)).toBe(0);
    console.log("Node rollback uploaded bytes:", bytesUploadedSince(beforeRollback));
    expect((await rolledBack.listTerminals()).find(({ id }) => id === rust.id)?.pid).toBe(rust.pid);
    await rolledBack.request("sendText", { id: rust.id, text: "echo rust-after-$((40+2))\r" });
    await until(() => rolledBack.request("capture", { id: rust.id }), ({ text }) => text.includes("rust-after-42"));
    await rolledBack.shutdownDaemons({ killTerminals: true });
  } finally {
    vi.unstubAllEnvs();
    app.closeAll();
    rustOnly.closeAll();
    await runner.run(host, ["sh", "-c", String.raw`find "$1" -name "moshi-v*.pid" -exec sed -n 's/.*"pid":\([0-9]*\).*/\1/p' {} + | xargs -r kill -TERM; rm -rf -- "$1"`, "wp13-cleanup", root]).catch(() => undefined);
    await runner.closeAll();
    rmSync(local, { recursive: true, force: true });
  }
}, 300_000);
