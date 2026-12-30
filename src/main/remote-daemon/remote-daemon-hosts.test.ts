// A remote host's daemon end to end on this machine: a stand-in ssh runs every remote command
// locally (under a scratch HOME), the "remote" install is the real daemon bundle with this
// machine's node-pty, and DaemonBackend reaches it through RemoteDaemonHosts over the bridge
// forwarding (exec channels running the uploaded Node), as a host refusing unix-socket forwarding
// would be reached. ssh -O forward itself is covered by the opt-in real-host test.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { duplexPair, type Duplex } from "node:stream";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// @ts-expect-error Shared CLI manifest builder has no declaration file.
import { createBuildManifest } from "../../../scripts/remote-daemon/daemon-build-inputs.mjs";
import { createRequestRouter } from "../../daemon/server/daemon-request-router";
import { TerminalHost } from "../../daemon/server/terminal-host";
import { createNoopDaemonLog } from "../../daemon/shared/daemon-log";
import type { HostRecord } from "../../shared/contracts";
import { DaemonClient } from "../daemon/daemon-client";
import type { SshAskpassService } from "../hosts/ssh-askpass";
import { KeychainSshRunner } from "../remote";
import { DaemonBackend } from "../sessions/DaemonBackend";
import { RemoteDaemonHosts, lingerWarning, progressText, type RemoteDaemonHostsOptions } from "./remote-daemon-hosts";
import { RemoteDaemonInstaller } from "./remote-daemon-installer";
import {
  CLEANUP_SCRIPT, ENDPOINTS_SCRIPT, LOCK_SCRIPT, PROBE_READONLY_SCRIPT, PROBE_SCRIPT,
  START_SCRIPT, STATUS_SCRIPT, TOKEN_SCRIPT, UNLOCK_SCRIPT,
} from "./remote-daemon-scripts";

const NODE_VERSION = "24.22.3";

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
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
    await new Promise((wait) => setTimeout(wait, 100));
  }
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("status text", () => {
  it("shows upload progress in MB and percent", () => {
    expect(progressText({ phase: "upload-runtime", sent: 22 * 1024 * 1024, total: 44 * 1024 * 1024 })).toBe(
      "正在上传 Node 运行时（首次部署）50%，22.0 / 44.0 MB",
    );
    expect(progressText({ phase: "start" })).toBe("正在启动后台进程…");
  });

  it("warns only when logind ends a user's processes and the user does not linger", () => {
    expect(lingerWarning({ killUserProcesses: "yes", linger: false, user: "dev" })).toContain("loginctl enable-linger dev");
    expect(lingerWarning({ killUserProcesses: "yes", linger: true, user: "dev" })).toBeUndefined();
    expect(lingerWarning({ killUserProcesses: "unset", linger: false, user: "dev" })).toBeUndefined();
    expect(lingerWarning({ killUserProcesses: "no", linger: false, user: "dev" })).toBeUndefined();
  });
});

describe("ensureRelay capability check and discovered metadata", () => {
  it("falls back to an independent relay when the active terminal daemon lacks mcp.reverse.v1 and keeps it on subsequent calls", async () => {
    const dir = mkdtempSync("/tmp/zz-rdh-cap-");
    const termSock = join(dir, "term.sock");
    const termTok = join(dir, "term.token");
    const relaySock = join(dir, "relay.sock");
    const relayTok = join(dir, "relay.token");
    for (const file of [termSock, termTok, relaySock, relayTok]) writeFileSync(file, "x");
    const host: HostRecord = {
      id: "host-228", displayName: "228", address: "192.0.2.24", sshPort: 22, username: "root",
      authKind: "ssh-agent", preferredTransport: "ssh", sessionKeeper: "daemon",
      createdAt: "", updatedAt: "",
    };
    const hosts = new RemoteDaemonHosts({
      transport: {} as unknown as KeychainSshRunner,
      artifactsDir: join(dir, "unused"),
      profile: "moshi-hub",
      localDir: dir,
      localUser: "me",
      hasDaemonSessions: () => false,
      onChange: () => undefined,
    });
    const listDaemonDiagnostics = vi.fn(async () => [{
      engine: "node" as const, daemonVersion: "0.14.0", pid: 100, protocolVersion: 1,
      terminals: 3, acceptingTerminals: true, isCurrentOwn: true, capabilities: [] as string[],
    }]);
    const shimMeta = vi.fn(() => ({ execPath: "/root/.moshi/daemon/runtimes/node/bin/node", entryPath: "/root/.moshi/daemon/versions/0.14.0/daemon-entry.js" }));
    // Inject an active legacy terminal entry (simulating an adopted 0.14.0 daemon).
    (hosts as unknown as { entries: Map<string, unknown> }).entries.set(host.id, {
      key: ["192.0.2.24", 22, "root", "", "ssh-agent", ""].join("\0"),
      host,
      manager: {
        ownPaths: { socketPath: termSock, tokenPath: termTok, runtimeDir: "/root/.moshi/daemon/run/moshi-hub", daemonVersion: "0.14.0", engine: "node" },
        listDaemonDiagnostics,
        stop: vi.fn(),
      },
      endpoints: { shimMeta },
      ready: true,
    });
    const openRelaySpy = vi.spyOn(hosts as unknown as { openRelay: (...args: unknown[]) => Promise<unknown> }, "openRelay")
      .mockImplementation(async (...args: unknown[]) => {
        const terminal = args[2] as { manager: { listDaemonDiagnostics: typeof listDaemonDiagnostics } } | undefined;
        const diag = (await terminal?.manager.listDaemonDiagnostics())?.find((row) => row.isCurrentOwn);
        if (diag?.capabilities.includes("mcp.reverse.v1")) {
          throw new Error("should not reuse legacy daemon");
        }
        return {
          socketPath: relaySock, tokenPath: relayTok, runtimeDir: "/root/.moshi/daemon/run/moshi-hub-relay",
          daemonVersion: "0.21.3", engine: "rust", relayOnly: true,
          execPath: "/root/.moshi/daemon/versions/0.21.3/moshi-daemon", remoteHome: "/root",
        };
      });
    try {
      const first = await hosts.ensureRelay(host);
      expect(first).toMatchObject({ socketPath: relaySock, relayOnly: true, engine: "rust", execPath: expect.stringContaining("moshi-daemon") });
      expect(listDaemonDiagnostics).toHaveBeenCalledOnce();
      // Subsequent ensureRelay calls must keep the working independent relay instead of falling back to the legacy terminal daemon.
      const second = await hosts.ensureRelay(host);
      expect(second).toEqual(first);
      expect(openRelaySpy).toHaveBeenCalledOnce();
    } finally {
      hosts.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("populates execPath and entryPath from discovered endpoint metadata when adopting an existing modern daemon", async () => {
    const dir = mkdtempSync("/tmp/zz-rdh-meta-");
    const termSock = join(dir, "term.sock");
    const termTok = join(dir, "term.token");
    for (const file of [termSock, termTok]) writeFileSync(file, "x");
    const host: HostRecord = {
      id: "host-modern", displayName: "modern", address: "192.0.2.20", sshPort: 22, username: "root",
      authKind: "ssh-agent", preferredTransport: "ssh", sessionKeeper: "daemon",
      createdAt: "", updatedAt: "",
    };
    const hosts = new RemoteDaemonHosts({
      transport: {} as unknown as KeychainSshRunner,
      artifactsDir: join(dir, "unused"),
      profile: "moshi-hub",
      localDir: dir,
      localUser: "me",
      hasDaemonSessions: () => false,
      onChange: () => undefined,
    });
    const listDaemonDiagnostics = vi.fn(async () => [{
      engine: "rust" as const, daemonVersion: "0.21.2", pid: 200, protocolVersion: 1,
      terminals: 1, acceptingTerminals: true, isCurrentOwn: true, capabilities: ["mcp.reverse.v1"],
    }]);
    // Entry has NO execPath/entryPath (simulating startup adoption via discover() without onEnsured),
    // but endpoints.shimMeta() provides the discovered executable path.
    (hosts as unknown as { entries: Map<string, unknown> }).entries.set(host.id, {
      key: ["192.0.2.20", 22, "root", "", "ssh-agent", ""].join("\0"),
      host,
      manager: {
        ownPaths: { socketPath: termSock, tokenPath: termTok, runtimeDir: "/root/.moshi/daemon/run/moshi-hub", daemonVersion: "0.21.2", engine: "rust" },
        listDaemonDiagnostics,
        stop: vi.fn(),
      },
      endpoints: {
        shimMeta: (socketPath: string) => (socketPath === termSock ? { execPath: "/root/.moshi/daemon/versions/0.21.2/moshi-daemon" } : undefined),
      },
      ready: true,
    });
    try {
      const endpoint = await hosts.ensureRelay(host);
      expect(endpoint).toMatchObject({
        socketPath: termSock,
        tokenPath: termTok,
        relayOnly: false,
        engine: "rust",
        execPath: "/root/.moshi/daemon/versions/0.21.2/moshi-daemon",
      });
      expect(listDaemonDiagnostics).toHaveBeenCalledOnce();
    } finally {
      hosts.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a remote host's daemon through RemoteDaemonHosts", { timeout: 120_000 }, () => {
  const host: HostRecord = {
    id: "remote-1",
    displayName: "remote",
    address: "10.0.0.9",
    sshPort: 22,
    username: "dev",
    authKind: "ssh-agent",
    preferredTransport: "ssh",
    sessionKeeper: "daemon",
    createdAt: "2026-11-19T00:00:00.000Z",
    updatedAt: "2026-11-19T00:00:00.000Z",
  };
  let scratch: string;
  let local: string;
  let artifacts: string;
  let runner: KeychainSshRunner;
  let remoteHosts: RemoteDaemonHosts;
  const notices: string[] = [];
  let deployed = 0;
  const onRelayClosed = vi.fn();

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), "zz-rdh-"));
    // Short: forwarded sockets live here.
    local = mkdtempSync("/tmp/zz-rdh-");
    const home = join(scratch, "home");
    const bin = join(scratch, "bin");
    mkdirSync(home);
    mkdirSync(bin);
    writeFileSync(join(bin, "uname"), "#!/bin/sh\ncase \"$1\" in -s) echo Linux ;; -m) echo x86_64 ;; *) echo Linux ;; esac\n");
    writeFileSync(join(bin, "getconf"), "#!/bin/sh\necho 'glibc 2.39'\n");
    // Runs the remote command here; `ssh -O ...` control requests have no master to talk to.
    writeFileSync(join(bin, "ssh"), `#!/bin/sh\nfor last; do :; done\ncase "$1" in -O) exit 255 ;; esac\nHOME='${home}'; PATH='${bin}':"$PATH"; export HOME PATH\nexec /bin/sh -c "$last"\n`);
    for (const file of ["uname", "getconf", "ssh"]) chmodSync(join(bin, file), 0o755);

    // The artifacts: the real daemon bundle with this machine's node-pty, and a "Node" that is
    // this machine's node reporting the pinned version.
    const stage = join(scratch, "stage");
    const bundle = join(stage, "daemon");
    await build({ configFile: resolve("vite.daemon.config.ts"), logLevel: "silent", build: { outDir: bundle, emptyOutDir: true } });
    cpSync(resolve("node_modules", "node-pty"), join(bundle, "node_modules", "node-pty"), { recursive: true, dereference: true });
    const nodeDir = `node-v${NODE_VERSION}-linux-x64`;
    mkdirSync(join(stage, "node", nodeDir, "bin"), { recursive: true });
    const nodeExe = join(stage, "node", nodeDir, "bin", "node");
    writeFileSync(nodeExe, `#!/bin/sh\n[ "$1" = --version ] && { echo v${NODE_VERSION}; exit 0; }\nexec '${process.execPath}' "$@"\n`);
    chmodSync(nodeExe, 0o755);
    const out = (artifacts = join(scratch, "artifacts"));
    mkdirSync(out);
    execFileSync("tar", ["-czf", join(out, "node.tar.gz"), "-C", join(stage, "node"), "."]);
    execFileSync("tar", ["-czf", join(out, "daemon.tar.gz"), "-C", bundle, "."]);
    const describeFile = (file: string) => ({ file, sha256: sha256(join(out, file)), size: statSync(join(out, file)).size });
    writeFileSync(join(out, "manifest.json"), JSON.stringify({
      schema: 1,
      version: "9.9.9-test",
      protocolVersion: 1,
      glibcFloor: "2.28",
      nodeVersion: NODE_VERSION,
      targets: { "linux-x64": { daemon: describeFile("daemon.tar.gz"), node: { ...describeFile("node.tar.gz"), dirName: nodeDir, executableSha256: sha256(nodeExe) } } },
    }));

    const askpass = { environmentForHost: async () => ({}) } as unknown as SshAskpassService;
    runner = new KeychainSshRunner(askpass, join(bin, "ssh"), join(local, "cm-%C"));
    remoteHosts = new RemoteDaemonHosts({
      transport: runner,
      artifactsDir: out,
      profile: "moshi-hub-test",
      localDir: local,
      localUser: "me",
      installRoot: join(scratch, "root"),
      daemonEnv: { HOME: join(scratch, "daemon-home"), SHELL: "/bin/sh" },
      hasDaemonSessions: () => false,
      onChange: (hostId) => {
        const notice = remoteHosts.notice(hostId);
        if (notice) notices.push(notice);
      },
      onDeployed: () => {
        deployed += 1;
      },
      onRelayClosed,
    });
  });

  afterAll(async () => {
    remoteHosts?.closeAll();
    // Stop the daemons the test started (their pid files name them).
    for (const dir of ["moshi-hub-test", "moshi-hub-upgrade", "moshi-hub-test-relay", "moshi-hub-darwin"].map((profile) => join(scratch, "root", "run", profile))) {
      for (const name of existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith(".pid")) : []) {
        const pid = Number(/"pid":(\d+)/u.exec(readFileSync(join(dir, name), "utf8"))?.[1]);
        try {
          if (pid) process.kill(pid, "SIGTERM");
        } catch {
          // Gone.
        }
      }
    }
    await new Promise((wait) => setTimeout(wait, 500));
    rmSync(scratch, { recursive: true, force: true });
    rmSync(local, { recursive: true, force: true });
  });

  async function exerciseDarwinHost(dir: string, daemonVersion: string, transport: RemoteDaemonHostsOptions["transport"],
    forwarding: "master" | "bridge") {
    vi.stubEnv("MOSHI_REMOTE_DAEMON_ENGINE", undefined);
    const deployed = vi.fn();
    const profile = "moshi-hub-darwin";
    const hosts = new RemoteDaemonHosts({
      transport, forwarding, artifactsDir: dir, profile, localDir: local, localUser: "me",
      installRoot: join(scratch, "root"), daemonEnv: { HOME: dir, SHELL: "/bin/sh" },
      hasDaemonSessions: () => false, onChange: vi.fn(), onDeployed: deployed,
    });
    const ensure = vi.spyOn(RemoteDaemonInstaller.prototype, "ensure");
    try {
      for (const [index, id] of ["cold", "adopted"].entries()) {
        expect(await hosts.list(host)).toEqual([]);
        await until(() => deployed.mock.calls.length, (count) => count === index + 1);
        expect((await hosts.list(host)).map((item) => item.id)).toEqual(index ? ["cold"] : []);
        const client = hosts.client(host);
        expect(await client.createTerminal({ id, cols: 80, rows: 24, cwd: dir, env: { HOME: dir } }))
          .toMatchObject({ id, daemonVersion });
        expect(await client.listDaemonDiagnostics()).toMatchObject([{ engine: "rust", isCurrentOwn: true, terminals: index + 1 }]);
        hosts.close(host.id);
      }
      expect(ensure).toHaveBeenCalledExactlyOnceWith(host, profile, "node");
    } finally {
      hosts.closeAll();
      ensure.mockRestore();
      vi.unstubAllEnvs();
    }
  }

  it("lists and creates terminals on cold and already-running Darwin arm64 Rust daemons with the default Node preference", async () => {
    const dir = mkdtempSync(join(scratch, "darwin-"));
    const native = process.env.MOSHI_RUST_DAEMON_BIN;
    const file = "moshi-daemon-darwin-arm64.tar.gz";
    const archive = join(dir, file);
    if (native) {
      cpSync(native, join(dir, "moshi-daemon"));
      execFileSync("tar", ["-czf", archive, "-C", dir, "moshi-daemon"]);
    }
    const rust = {
      sourceHash: "a".repeat(64), executableSha256: native ? sha256(native) : "b".repeat(64),
      daemon: { file, size: native ? statSync(archive).size : 1, sha256: native ? sha256(archive) : "c".repeat(64) },
    };
    const manifest = createBuildManifest({ version: "1.0.0", protocolVersion: 1, release: true, epoch: "1",
      targets: { "darwin-arm64": { rust } } });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    const daemonVersion: string = manifest.targets["darwin-arm64"].rust.installId;
    if (native) {
      // As in stream-v2.test.ts, allow running the same assertions against a native Rust binary.
      const uname = join(scratch, "bin", "uname");
      const original = readFileSync(uname);
      try {
        writeFileSync(uname, '#!/bin/sh\ncase "$1" in -m) echo arm64 ;; *) echo Darwin ;; esac\n');
        await exerciseDarwinHost(dir, daemonVersion, runner, "bridge");
      } finally {
        writeFileSync(uname, original);
      }
      return;
    }
    const identity = { daemonVersion, protocolVersion: 1, pid: 42, launchNonce: "nonce", startedAtMs: 1 };
    const ready = JSON.stringify({ ...identity, type: "ready", socketPath: "/r/m.sock", tokenPath: "/r/m.token" });
    const name = "moshi-v1-" + daemonVersion;
    // Simulate the SSH script replies for an installed build. The real installer selects
    // the engine, and the client talks to the request router over two in-memory channels.
    const facts = ["os Darwin", "arch arm64", "home /home/dev", "root /r", "exec yes", "writable yes",
      "tool tar", "tool gzip", "tool sha256"];
    let launches = 0;
    const ssh: RemoteDaemonHostsOptions["transport"] = {
      async run(_host, argv) {
        let lines: string[];
        switch (argv[2]) {
          case PROBE_SCRIPT: case PROBE_READONLY_SCRIPT: lines = facts; break;
          case STATUS_SCRIPT: lines = ["runtime ready", "version ready"]; break;
          case LOCK_SCRIPT: lines = ["acquired"]; break;
          case UNLOCK_SCRIPT: case CLEANUP_SCRIPT: lines = []; break;
          case START_SCRIPT:
            launches++;
            lines = [`started ${ready}`];
            break;
          case ENDPOINTS_SCRIPT:
            lines = ["root /r"];
            if (launches) lines.push(`endpoint ${name} rust live 42 nonce moshi-daemon 1.0.0 ${ready}`);
            break;
          case TOKEN_SCRIPT: lines = ["token test"]; break;
          default: throw new Error("Unexpected SSH command");
        }
        return { stdout: [...lines, "done"].map((line) => "MOSHI_RD " + line).join("\n"), stderr: "", exitCode: 0 };
      },
      uploadFile: vi.fn(), forwardUnixSocket: vi.fn(), cancelUnixForward: vi.fn(), spawnStream: vi.fn(),
    };
    const pty = createRequire(import.meta.url)("node-pty") as typeof import("node-pty");
    const terminals = new TerminalHost({
      spawnPty: (file, args, options) => pty.spawn(file, args, options), shell: "/bin/sh",
      daemonSocketPath: "/r/m.sock", history: null, log: createNoopDaemonLog(), onCreated: vi.fn(), onClosed: vi.fn(),
    });
    const retire = vi.fn();
    const route = createRequestRouter({
      host: terminals, identity, retire, shutdown: vi.fn(), attach: vi.fn(), detach: vi.fn(),
      broadcastOptions: vi.fn(), restoreOrphans: async () => [], isAcceptingTerminals: () => true, homeDir: dir,
    });
    const transport = vi.spyOn(DaemonClient.prototype as unknown as { openTransport(): Promise<Duplex> }, "openTransport")
      .mockImplementation(async () => {
        const [socket, peer] = duplexPair();
        peer.on("data", async (chunk: Buffer) => {
          const request = JSON.parse(chunk.toString());
          const reply = request.type === "hello" ? { type: "hello", ok: request.token === "test", daemon: identity }
            : { id: request.id, ok: true, payload: await route("test", request) };
          peer.write(JSON.stringify(reply) + "\n");
        });
        return socket;
      });
    try {
      await exerciseDarwinHost(dir, daemonVersion, ssh, "master");
      expect(launches).toBe(1);
      expect(retire).not.toHaveBeenCalled();
    } finally {
      transport.mockRestore();
      await terminals.endProcessesKeepingHistory(50, 500);
      terminals.disposeAll();
    }
  });

  it("deploys in the background, then serves sessions with the hook environment, and reconnects after the link drops", async () => {
    const backend = new DaemonBackend({} as never, { remote: remoteHosts, localUser: "me" });
    expect(backend.serves(host)).toBe(true);
    expect(backend.serves({ ...host, sessionKeeper: "tmux" })).toBe(false);

    // The first listing does not wait for the deploy; its progress shows as the host's notice.
    expect(await backend.listSessions(host)).toEqual([]);
    await until(() => deployed, (count) => count > 0);
    expect(remoteHosts.notice(host.id)).toBeUndefined();
    expect(notices).toEqual(expect.arrayContaining(["正在检查主机，准备后台进程…", "正在启动后台进程…"]));
    expect(notices.some((notice) => notice.startsWith("正在上传 Node 运行时（首次部署）"))).toBe(true);
    expect(await backend.listSessions(host)).toEqual([]);

    const session = await backend.createSession(host, { hostId: host.id, name: "work" });
    expect(session).toMatchObject({ name: "work", backend: "moshi" });
    const panes = await backend.panes(host);
    expect(panes).toHaveLength(1);
    const paneId = panes[0].paneId;
    const client = remoteHosts.client(host);
    const { socketPath, tokenPath, runtimeDir, daemonVersion } = client.ownPaths;
    expect(await remoteHosts.ensureRelay(host)).toMatchObject({
      socketPath,
      tokenPath,
      runtimeDir,
      daemonVersion,
      engine: "node",
      relayOnly: false,
      execPath: expect.stringMatching(/\/bin\/node$/u),
      entryPath: expect.stringMatching(/\/daemon-entry\.js$/u),
      remoteHome: expect.any(String),
    });
    remoteHosts.releaseRelay(host.id);
    expect(existsSync(socketPath)).toBe(true);
    expect(await client.listTerminals()).toMatchObject([{ name: "work" }]);
    await client.request("sendText", { id: paneId, text: 'echo "pane=$MOSHI_PANE node=$MOSHI_NODE tool=$MOSHI_PANE_TOOL"\r' });
    const captured = await until(() => backend.capture(host, paneId), (text) => /^pane=d[0-9a-f]{10} node=/mu.test(text));
    const line = captured.split("\n").find((row) => row.startsWith("pane="))!;
    expect(line).toContain(`pane=${paneId}`);
    // The binary running the daemon (here the stand-in "Node" execs this machine's node; on a
    // host it is the uploaded one, as the real-host test checks).
    expect(line).toContain(`node=${process.execPath}`);
    expect(line).toMatch(/ tool=\S*\/root\/versions\/9\.9\.9-test\/moshi-pane\.js$/u);
    // A hook in that terminal reports through the uploaded moshi-pane, as in a local daemon terminal.
    await client.request("sendText", { id: paneId, text: `echo '{"prompt":"hi"}' | "$MOSHI_NODE" "$MOSHI_PANE_TOOL" hook claude UserPromptSubmit $$ && echo tool-ok\r` });
    await until(() => backend.capture(host, paneId), (text) => /^tool-ok$/mu.test(text));
    const hooked = await until(() => backend.panes(host), (rows) => rows[0]?.agent === "claude");
    expect(hooked[0]).toMatchObject({ paneId, agent: "claude", state: "working" });

    // The link drops (every bridge exec channel ends, as when the ssh master closes): the manager
    // deploys again (finding the daemon running) and the terminal is still there.
    const reconnected = new Promise<void>((done) => client.onReconnected(done));
    // Only this test's bridges: they name this test's daemon socket.
    execFileSync("pkill", ["-f", "MOSHI_BRIDGE_READY.*moshi-v1-9\\.9\\.9-test\\.sock"]);
    await reconnected;
    const again = await until(() => backend.capture(host, paneId), (text) => text.includes("tool-ok"));
    expect(again).toContain("tool-ok");

    // Disconnecting the host leaves the daemon and its terminal running for the next connect.
    remoteHosts.close(host.id);
    expect(onRelayClosed).toHaveBeenCalledWith(host.id);
    expect(await backend.listSessions(host)).toEqual([]);
    await until(() => deployed, (count) => count > 1);
    expect((await backend.listSessions(host)).map((info) => info.name)).toEqual(["work"]);
    await backend.killSession(host, "work");
  });

  it("deploys a separate relay for tmux and keeps the host out of daemon session routing", async () => {
    const tmuxHost: HostRecord = { ...host, id: "tmux-only", sessionKeeper: "tmux" };
    const backend = new DaemonBackend({} as never, { remote: remoteHosts, localUser: "me" });
    const ensure = vi.spyOn(RemoteDaemonInstaller.prototype, "ensure");
    try {
      expect(remoteHosts.wanted(tmuxHost)).toBe(false);
      const [relay, concurrent] = await Promise.all([remoteHosts.ensureRelay(tmuxHost), remoteHosts.ensureRelay(tmuxHost)]);
      expect(concurrent).toEqual(relay);
      expect(ensure).toHaveBeenCalledExactlyOnceWith(tmuxHost, "moshi-hub-test-relay", "node", { relayOnly: true });
      expect(relay).toMatchObject({ engine: "node", runtimeDir: join(scratch, "root", "run", "moshi-hub-test-relay"), relayOnly: true });
      expect(existsSync(relay.socketPath)).toBe(true);
      expect(backend.serves(tmuxHost)).toBe(false);
      expect(remoteHosts.notice(tmuxHost.id)).toBeUndefined();
      remoteHosts.releaseRelay(tmuxHost.id);
      expect(existsSync(relay.tokenPath)).toBe(false);
      await until(() => existsSync(relay.socketPath), (exists) => !exists);

      const reopened = await remoteHosts.ensureRelay(tmuxHost);
      onRelayClosed.mockClear();
      remoteHosts.closeAll();
      expect(onRelayClosed).toHaveBeenCalledWith(tmuxHost.id);
      expect(existsSync(reopened.tokenPath)).toBe(false);
    } finally {
      ensure.mockRestore();
      remoteHosts.releaseRelay(tmuxHost.id);
    }
  });

  it("reports missing artifacts from a read-only probe without using SSH", async () => {
    const run = vi.fn();
    const hosts = new RemoteDaemonHosts({
      transport: { run } as unknown as KeychainSshRunner,
      artifactsDir: join(scratch, "missing-artifacts"),
      profile: "moshi-hub-test",
      localDir: local,
      localUser: "me",
      hasDaemonSessions: () => false,
      onChange: () => undefined,
    });
    expect(await hosts.probeReadOnly(host)).toMatchObject({
      supported: false, unsupportedReason: expect.stringContaining("build:remote-daemon"),
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("delegates the read-only probe without creating the remote install root", async () => {
    const installRoot = join(scratch, "readonly-root");
    const hosts = new RemoteDaemonHosts({
      transport: runner,
      artifactsDir: artifacts,
      profile: "moshi-hub-test",
      localDir: local,
      localUser: "me",
      installRoot,
      hasDaemonSessions: () => false,
      onChange: () => undefined,
    });
    expect(await hosts.probeReadOnly(host)).toMatchObject({
      supported: true, os: "Linux", arch: "x64", daemonEngine: "node",
    });
    expect(existsSync(installRoot)).toBe(false);
  });

  it("keeps using an older build's busy daemon after an upgrade, and starts its own once that one runs nothing", async () => {
    // Another build of the same daemon: only the manifest's version differs.
    const newer = join(scratch, "artifacts-newer");
    cpSync(artifacts, newer, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(newer, "manifest.json"), "utf8"));
    writeFileSync(join(newer, "manifest.json"), JSON.stringify({ ...manifest, version: "9.9.10-test" }));
    const build = (artifactsDir: string) => new RemoteDaemonHosts({
      transport: runner,
      artifactsDir,
      profile: "moshi-hub-upgrade",
      localDir: local,
      localUser: "me",
      installRoot: join(scratch, "root"),
      daemonEnv: { HOME: join(scratch, "daemon-home"), SHELL: "/bin/sh" },
      hasDaemonSessions: () => false,
      onChange: () => undefined,
    });
    const run = join(scratch, "root", "run", "moshi-hub-upgrade");
    const versions = async (hosts: RemoteDaemonHosts) =>
      (await hosts.client(host).listTerminals()).map((info) => [info.name, info.daemonVersion]).sort();

    const opened: RemoteDaemonHosts[] = [];
    const open = (artifactsDir: string) => {
      const hosts = build(artifactsDir);
      opened.push(hosts);
      return hosts;
    };
    try {
      // The older build's Moshi runs a terminal on the host, then quits (its daemon keeps running).
      const older = open(artifacts);
      const olderBackend = new DaemonBackend({} as never, { remote: older, localUser: "me" });
      await older.client(host).start();
      await olderBackend.createSession(host, { hostId: host.id, name: "busy" });
      older.closeAll();

      // The newer build keeps using it, for new terminals too, and starts no daemon of its own.
      const newerHosts = open(newer);
      const backend = new DaemonBackend({} as never, { remote: newerHosts, localUser: "me" });
      const client = newerHosts.client(host);
      await client.start();
      expect(client.ownPaths.daemonVersion).toBe("9.9.9-test");
      await backend.createSession(host, { hostId: host.id, name: "second" });
      expect(await versions(newerHosts)).toEqual([["busy", "9.9.9-test"], ["second", "9.9.9-test"]]);
      expect(existsSync(join(run, "moshi-v1-9.9.10-test.pid"))).toBe(false);
      // Installed already, for when it is needed.
      expect(existsSync(join(scratch, "root", "versions", "9.9.10-test", ".install-complete"))).toBe(true);

      // Once the older daemon runs nothing, the next terminal starts the newer one; the older leaves.
      await backend.killSession(host, "busy");
      await backend.killSession(host, "second");
      await until(() => client.listTerminals(), (list) => list.length === 0);
      await backend.createSession(host, { hostId: host.id, name: "fresh" });
      expect(await versions(newerHosts)).toEqual([["fresh", "9.9.10-test"]]);
      await until(() => existsSync(join(run, "moshi-v1-9.9.9-test.token")), (exists) => !exists);
      await backend.killSession(host, "fresh");
    } finally {
      // A failure must not leave a manager reconnecting (and relaunching) after the cleanup.
      for (const hosts of opened) hosts.closeAll();
    }
  });
});
