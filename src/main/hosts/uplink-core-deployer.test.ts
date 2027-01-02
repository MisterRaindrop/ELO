import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AppSnapshot, HostRecord } from "../../shared/contracts";
import type { HostBinding } from "../../shared/uplink/contracts";
import { desktopId } from "./host-uplink-store";
import { coreRootCandidates, UplinkCoreDeployer } from "./uplink-core-deployer";

const target = { address: "build.test", username: "dev", sshPort: 22 };
const host: HostRecord = {
  ...target, id: "local-id", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
  displayName: 'Build "A" %n $USER & <B>',
};
const wire = "0123456789abcdef0123456789abcdef";
const binding: HostBinding = {
  bindingId: "binding", bindingRevision: 1, boundTarget: target, localHostId: host.id,
  uplinkHostId: desktopId(wire), sshLoopbackPort: 22, noisePubKey: "public", routePolicy: "auto",
  spaceId: "team", relayUrl: "https://relay.test", enrolledAt: "today",
};

const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

describe("Core deployment safety", () => {
  it("uses this host's directories and current worktrees, with literal defaults", () => {
    const session = { id: "a", hostId: host.id, provider: "tmux", remoteSessionId: "a", runtimeState: "idle" } as const;
    const snapshot: AppSnapshot = {
      language: "en", tasks: [], stages: [],
      hosts: [{ host, runtimeState: "online", sessions: [
        { ...session, cwd: "/recent", worktree: { path: "/worktree", repo: "/repo" } },
        { ...session, cwd: "/recent", worktree: { path: "/stale", repo: "/private", connectionKey: "changed" } },
        { ...session, hostId: "elsewhere", cwd: "/other" }, { ...session, cwd: "/../no" },
      ] }],
    };
    expect(coreRootCandidates(host, snapshot, {
      expanded: [], directories: [{ hostId: host.id, path: "~/code" }, { hostId: "other", path: "/private" }],
      directoryOrders: { [host.id]: ["/recent", "/"] }, pinnedWorktrees: [{ hostId: host.id, path: "/pinned" }],
    })).toEqual(["~/code", "/pinned", "/recent", "/repo", "/worktree", "/workspace", "/data", "~"]);
  });

  it("rejects unknown targets, unsupported builds and missing artifacts without running a command", async () => {
    const remote = { host, binding, os: "Linux", machine: "i386", run: vi.fn() };
    const deployer = new UplinkCoreDeployer({ connect: async () => remote, artifactDirs: [] });
    expect((await deployer.deployRemoteCore(host.id)).error).toContain("Unsupported");
    remote.machine = "aarch64";
    expect((await deployer.deployRemoteCore(host.id)).error).toContain("elo-core-linux-arm64.tar.gz");
    expect((await deployer.deployRemoteCore("other")).ok).toBe(false);
    expect(remote.run).not.toHaveBeenCalled();
    const failed = new UplinkCoreDeployer({ connect: async () => { throw new Error("credential"); }, artifactDirs: [] });
    expect(JSON.stringify(await failed.deployRemoteCore(host.id))).not.toContain("credential");
  });
});

// Execute the actual SSH payloads in an isolated HOME. No service manager, agent
// settings, production credentials, external SSH or relay are used.
async function fixture(platform = "linux", listen = true, supportsDisplayName = true) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "elo-core-")));
  const path = (file: string) => join(home, file);
  const socket = path(".moshi/run/mobile.sock");
  const server = createServer((client) => client.end());
  onTestFinished(async () => {
    if (server.listening) server.close();
    await rm(home, { recursive: true, force: true });
  });
  const script = async (exe: string, source: string) => writeFile(path(exe), "#!/bin/sh\n" + source + "\n", { mode: 0o755 });
  const project = "my 'project' $(touch NO) %n $x";
  for (const dir of [".local/bin", ".moshi/run", ".claude", ".codex", project, "out/core", "out/chat-host", "bin"]) {
    await mkdir(path(dir), { recursive: true });
  }
  if (listen) {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve))
      .catch((error: NodeJS.ErrnoException) => { if (error.code !== "EPERM") throw error; });
  }
  for (const tool of ["systemctl", "launchctl", "loginctl"]) {
    await script("bin/" + tool, `echo "${tool} $*" >> "$HOME/manager"\n${tool === "loginctl" ? "exit 1" : "exit 0"}`);
  }
  await script("bin/sleep", "/bin/sleep 0.02");
  await script("bin/node", 'test "$1" = -v && echo v22.5.0');
  await writeFile(path("out/chat-host/elo-chat-host.mjs"), "// 远端聊天\n");
  await script(".local/bin/elo-uplink", 'echo "$*" > "$HOME/up"');
  await script("elo-core", `case "$1" in
    --version) echo 'elo-core 0.1.0' ;;
    serve) echo '${supportsDisplayName ? "--display-name" : "--old"}' ;;
    notify-hook) if [ "$2" != --help ]; then echo "$*" > "$HOME/wake"; exit 1; fi ;;
    *) exit 1 ;;
  esac`);
  const raw = await readFile(path("elo-core"));
  const bytes = execFileSync("tar", ["-czf", "-", "elo-core"], { cwd: home, env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const arch = platform === "linux" ? "x64" : "arm64";
  const file = `elo-core-${platform}-${arch}.tar.gz`;
  const record = { platform, arch, file, archiveSha256: hash(bytes), binarySha256: hash(raw) };
  const saveManifest = () => writeFile(path("out/core/core-manifest.json"),
    JSON.stringify({ protocolVersion: 1, version: "0.1.0", artifacts: [record] }));
  await saveManifest();
  await writeFile(path("out/core/" + file), bytes);
  const env = { HOME: home, PATH: path("bin") + ":" + process.env.PATH };
  const run = vi.fn(async (argv: string[], input?: string | Buffer, timeoutMs = 5000) => {
    if (argv[3] === "verify-core" && listen && !server.listening) {
      // Network-restricted test workers deny even a private Unix listener.
      // Still require the actual detached Uplink command to have succeeded.
      expect(argv[2]).toContain("s.connect(sys.argv[1])");
      await vi.waitFor(async () => expect((await stat(path(".moshi/run/" + argv[4] + "/ok"))).isFile()).toBe(true));
      return "ready";
    }
    const result = spawnSync(argv[0], argv.slice(1), { cwd: home, env, input, encoding: "utf8", timeout: Math.max(20_000, timeoutMs) });
    if (result.status !== 0) throw new Error("private SSH error " + result.stderr);
    return result.stdout.trim();
  });
  const deployer = new UplinkCoreDeployer({
    artifactDirs: [path("absent"), path("out/core")],
    connect: async () => ({ host, binding, os: platform === "linux" ? "Linux" : "Darwin",
      machine: platform === "linux" ? "x86_64" : "arm64", run }),
    getProjects: async () => ({ expanded: [], directories: [
      { hostId: host.id, path: "~/" + project }, { hostId: host.id, path: "~/gone" },
    ] }),
  });
  return { deployer, path, home, project, env, run, record, saveManifest, raw };
}

describe.skipIf(process.platform === "win32")("Core SSH deployment scripts", () => {
  it("finds the packaged chat host alongside Resources/core and accepts newer Node versions", async () => {
    const { path, run, project } = await fixture();
    await rename(path("out"), path("Resources"));
    await writeFile(path("bin/node"), "#!/bin/sh\necho v24.0.0\n");
    const deployer = new UplinkCoreDeployer({
      artifactDirs: [path("Resources/core"), path("Resources")],
      connect: async () => ({ host, binding, os: "Linux", machine: "x86_64", run }),
    });
    expect(await deployer.deployRemoteCore(host.id, { roots: [path(project)] })).toMatchObject({ ok: true });
    expect(await readFile(path(".moshi/bin/elo-chat-host.mjs"), "utf8")).toBe("// 远端聊天\n");
  });

  it("checks Node before replacing an existing installation and rejects a missing bundle", async () => {
    const { deployer, path, run } = await fixture();
    await writeFile(path("bin/node"), "#!/bin/sh\necho v22.4.9\n");
    expect(await deployer.deployRemoteCore(host.id)).toMatchObject({ ok: false, error: expect.stringContaining("22.5") });
    expect(run.mock.calls.map(([args]) => args[3])).toEqual(["core-roots", "chat-host-node"]);
    await rm(path("out/chat-host/elo-chat-host.mjs"));
    expect((await deployer.deployRemoteCore(host.id)).error).toContain("elo-chat-host.mjs");
  });

  it("verifies the actual uploaded bytes before atomic replacement and cleans up a short transfer", async () => {
    const { deployer, path, run } = await fixture();
    await mkdir(path(".moshi/bin"));
    await writeFile(path(".moshi/bin/elo-chat-host.mjs"), "old");
    const execute = run.getMockImplementation()!;
    run.mockImplementation((args, input, timeout) => execute(args, args[3] === "install-chat-host" ? "short" : input, timeout));
    expect(await deployer.deployRemoteCore(host.id)).toMatchObject({ ok: false, error: expect.stringContaining("SHA-256") });
    expect(await readFile(path(".moshi/bin/elo-chat-host.mjs"), "utf8")).toBe("old");
    expect(await readdir(path(".moshi/bin"))).toEqual(["elo-chat-host.mjs"]);
  });

  it("deploys and upgrades a verified binary and merges both agents' hooks idempotently", async () => {
    const { deployer, path, home, project, env, raw } = await fixture();
    const group = { matcher: "keep", hooks: [{ type: "command", command: "keep me" }] };
    const settings = JSON.stringify({ env: { KEY: "kept" }, hooks: { Stop: [group], Notification: [group], PostToolUse: [group] } });
    await writeFile(path(".claude/settings.json"), settings);
    await writeFile(path(".codex/hooks.json"), JSON.stringify({ hooks: { Stop: [group] } }));
    await writeFile(path(".codex/config.toml"), "# user trust state");
    for (let i = 0; i < 2; i++) {
      const result = await deployer.deployRemoteCore(host.id, { enableHooks: true });
      expect(result).toMatchObject({ ok: true, coreVersion: "0.1.0", hooksInstalled: true, socketReady: true });
      expect(result.roots).toContain(path(project));
      expect(result.roots).toContain(home);
      expect(result.roots).not.toContain(path("gone"));
    }
    expect(await readFile(path(".local/bin/elo-core"))).toEqual(raw);
    expect(await readFile(path(".moshi/bin/elo-chat-host.mjs"), "utf8")).toBe("// 远端聊天\n");
    expect((await stat(path(".moshi/bin/elo-chat-host.mjs"))).mode & 0o777).toBe(0o755);
    expect((await stat(path(".local/bin/elo-core"))).mode & 0o777).toBe(0o755);
    expect(await readFile(path("up"), "utf8")).toBe("up --with-core --core-uds " + path(".moshi/run/mobile.sock") + "\n");
    const unit = await readFile(path(".config/systemd/user/elo-serve.service"), "utf8");
    expect(unit).toContain('"--host-id" "' + wire + '"');
    expect(unit).toContain('"--always-on" "true"');
    expect(unit).toContain('"--display-name" "Build \\"A\\" %%n $$USER & <B>"');
    expect(unit).toContain('"--root" "' + path("my 'project' $$(touch NO) %%n $$x") + '"');
    expect(await readdir(home)).not.toContain("NO");
    expect(await readFile(path("manager"), "utf8")).toMatch(/enable-linger.*\n[\s\S]*--user restart elo-serve.service/u);
    const claude = JSON.parse(await readFile(path(".claude/settings.json"), "utf8"));
    expect(claude).toMatchObject({ env: { KEY: "kept" }, hooks: { PostToolUse: [group] } });
    for (const event of ["Stop", "Notification"]) {
      expect(claude.hooks[event]).toHaveLength(2);
      expect(claude.hooks[event][0]).toEqual(group);
    }
    const codex = JSON.parse(await readFile(path(".codex/hooks.json"), "utf8"));
    expect(codex.hooks.Stop).toHaveLength(2);
    expect(codex.hooks.Stop[0]).toEqual(group);
    expect(codex.hooks.PermissionRequest[0].hooks[0].command).toContain("approval_needed");
    expect(await readFile(path(".codex/config.toml"), "utf8")).toBe("# user trust state");
    const notify = spawnSync("sh", ["-c", claude.hooks.Stop[1].hooks[0].command],
      { env, input: "private agent payload", timeout: 2000 });
    expect(notify.status).toBe(0);
    await vi.waitFor(async () => expect(await readFile(path("wake"), "utf8")).toBe("notify-hook --event agent_completed\n"));
  });

  it("installs a macOS LaunchAgent with escaped arguments and respects explicit roots and hook opt-out", async () => {
    const { deployer, path, project } = await fixture("darwin");
    const result = await deployer.deployRemoteCore(host.id, { roots: [path(project)], enableHooks: false });
    expect(result).toEqual({ ok: true, coreVersion: "0.1.0", hooksInstalled: false, socketReady: true, roots: [path(project)] });
    const plist = await readFile(path("Library/LaunchAgents/com.misterraindrop.elo.serve.plist"), "utf8");
    expect(plist).toContain('<string>Build "A" %n $USER &amp; &lt;B&gt;</string>');
    expect(plist).toContain("<string>--uplink-uds</string>");
    expect(await readFile(path("manager"), "utf8")).toContain("launchctl bootstrap gui/");
    expect(await readdir(path(".claude"))).toEqual([]);
    expect(await readdir(path(".local/bin"))).not.toContain("elo-hook-notify");
  });

  it("fails closed on archive tampering, wrong binary digest and empty explicit roots", async () => {
    const { deployer, path, record, saveManifest, run } = await fixture();
    const before = record.archiveSha256;
    record.archiveSha256 = "0".repeat(64);
    await saveManifest();
    expect((await deployer.deployRemoteCore(host.id)).error).toMatch(/checksum/u);
    expect(run).not.toHaveBeenCalled();
    record.archiveSha256 = before;
    record.binarySha256 = "0".repeat(64);
    await saveManifest();
    await writeFile(path(".local/bin/elo-core"), "old");
    expect((await deployer.deployRemoteCore(host.id, { roots: ["/does-not-exist"] })).error).toMatch(/roots/u);
    expect((await deployer.deployRemoteCore(host.id)).error).toMatch(/verification/u);
    expect(await readFile(path(".local/bin/elo-core"), "utf8")).toBe("old");
  });

  it("reports a failed listener even when the service manager returned success", async () => {
    const { deployer } = await fixture("linux", false);
    expect(await deployer.deployRemoteCore(host.id)).toMatchObject({ ok: false, socketReady: false, error: expect.stringMatching(/socket/) });
  });

  it("leaves the current executable and service untouched for a pre-federation archive", async () => {
    const { deployer, path } = await fixture("linux", false, false);
    await writeFile(path(".local/bin/elo-core"), "current");
    expect(await deployer.deployRemoteCore(host.id)).toMatchObject({ ok: false, error: expect.stringMatching(/--display-name/) });
    expect(await readFile(path(".local/bin/elo-core"), "utf8")).toBe("current");
    await expect(stat(path("manager"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves absent agent settings alone unless the caller opts in", async () => {
    const { deployer, path } = await fixture();
    expect(await deployer.deployRemoteCore(host.id)).toMatchObject({ ok: true, hooksInstalled: false });
    expect(await readdir(path(".claude"))).toEqual([]);
    expect(await readdir(path(".codex"))).toEqual([]);
    expect(await deployer.deployRemoteCore(host.id, { enableHooks: true })).toMatchObject({ ok: true, hooksInstalled: true });
    expect(await readdir(path(".claude"))).toEqual(["settings.json"]);
    expect(await readdir(path(".codex"))).toEqual(["hooks.json"]);
  });

  it("preserves malformed settings and reports partial readiness instead of resetting hooks", async () => {
    const { deployer, path } = await fixture();
    await writeFile(path(".claude/settings.json"), '{"hooks":{"Stop":"invalid"}}');
    const result = await deployer.deployRemoteCore(host.id, { enableHooks: true });
    expect(result).toMatchObject({ ok: false, socketReady: true, hooksInstalled: false });
    expect(result.error).not.toContain("private SSH error");
    expect(await readFile(path(".claude/settings.json"), "utf8")).toBe('{"hooks":{"Stop":"invalid"}}');
    expect(await readdir(path(".codex"))).toEqual([]);
  });
});
