import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { MCP_REVERSE_CAPABILITY } from "../../shared/mcp/mcp-bridge-protocol";
import type { LocalSkillAssetStatus, RemoteMcpProbeSummary } from "../../shared/settings/agent-hub-channels";
import { ExecFileProcessRunner, type RemoteCommandRunner } from "../providers/ccmux/ssh-runner";
import type { RemoteRelayEndpoint } from "../remote-daemon/remote-daemon-hosts";
import { RemoteShareStore } from "./remote-share-store";
import { AgentHubService } from "./agent-hub-service";

const hostA: HostRecord = {
  id: "host-a",
  displayName: "GPU-A",
  address: "10.0.0.21",
  sshPort: 22,
  username: "alice",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-12-09T00:00:00Z",
  updatedAt: "2026-12-09T00:00:00Z",
};

const okProbe: RemoteMcpProbeSummary = {
  checkedAt: "2026-12-09T00:00:00Z",
  os: "Linux",
  arch: "x64",
  supported: true,
  daemonEngine: "rust",
  claudeDetected: true,
  codexDetected: false,
};

function startFakeDaemon(socketPath: string, mode: "old-daemon" | "reverse-mcp", proxySocketPath = "/tmp/fake-proxy.sock"): Promise<{ server: Server; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as { type?: string; role?: string; macId?: string; profile?: string; requestId?: string };
          if (msg.type === "hello") {
            if (mode === "old-daemon") {
              socket.end(`${JSON.stringify({ type: "hello", ok: false, error: "Invalid role" })}\n`);
            } else {
              socket.write(`${JSON.stringify({ type: "hello", ok: true, daemonVersion: "0.15.0", capabilities: [MCP_REVERSE_CAPABILITY] })}\n`);
            }
          } else if (msg.type === "mcp.register") {
            socket.write(`${JSON.stringify({ type: "mcp.registered", proxySocketPath, descriptorPath: "/tmp/fake.json", active: true })}\n`);
          }
        }
      });
    });
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolve({
        server,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe("AgentHubService Phase 2B orchestration", () => {
  let root: string;
  let dataDir: string;
  let runtimeDir: string;
  let homeDir: string;
  const closers: Array<() => Promise<void>> = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "moshi-hub-svc-"));
    dataDir = join(root, "data");
    runtimeDir = join(root, "run");
    homeDir = join(root, "home");
    mkdirSync(homeDir);
  });

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!().catch(() => undefined);
    }
    rmSync(root, { recursive: true, force: true });
  });

  function makeService(overrides: {
    ensureRelay?: (host: HostRecord, opts?: { upgrade?: boolean; refresh?: boolean }) => Promise<RemoteRelayEndpoint>;
    releaseRelay?: (hostId: string) => void;
    probeReadOnly?: (host: HostRecord) => Promise<RemoteMcpProbeSummary>;
    online?: () => boolean;
    hosts?: HostRecord[];
    listTools?: () => Promise<unknown[]>;
    runSsh?: RemoteCommandRunner["run"];
  }) {
    const releaseRelay = overrides.releaseRelay ?? vi.fn();
    const runSsh = overrides.runSsh ?? vi.fn(async (_host: HostRecord, argv: readonly string[]) => {
      const script = argv.join(" ");
      if (script.includes("MOSHI_MCP_SHIM_V1")) {
        return { stdout: "MOSHI_MCP_SHIM_V1\n/home/alice\nMOSHI_MCP_SHIM_END\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const service = new AgentHubService({
      profile: "moshi-hub-test",
      dataDirectory: dataDir,
      runtimeDir,
      daemonEntryPath: join(root, "daemon-entry.js"),
      homeDir,
      mcpServer: {
        hostedStatus: () => ({ configured: true, running: false, url: null, mayWrite: false, scope: "read-only" }),
        handleJsonRpc: async () => ({ jsonrpc: "2.0", id: 1, result: {} }),
        listToolsForCaller: overrides.listTools ?? (async () => []),
      },
      plugins: {
        enabledKeys: () => [],
        enabledRoot: () => undefined,
      },
      remoteDaemons: {
        ensureRelay: overrides.ensureRelay ?? vi.fn(),
        releaseRelay,
        probeReadOnly: overrides.probeReadOnly ?? (async () => okProbe),
      },
      remoteRunner: { run: runSsh },
      listRemoteHosts: () => (overrides.hosts ?? [hostA]).map(host => ({ host, connected: overrides.online?.() ?? true, sessionKeeper: "daemon" as const })),
    });
    closers.push(() => service.stop());
    return { service, releaseRelay, runSsh };
  }

  it.skipIf(process.platform === "win32")("refreshes marketplace-only candidates on save and delete while retaining installed sources", async () => {
    const { service, runSsh } = makeService({ online: () => false });
    const plugins = join(homeDir, ".claude/plugins");
    const installLocation = join(plugins, "marketplaces/tools");
    const installPath = join(plugins, "cache/tools/pkg/1");
    function skill(root: string, slug: string) {
      const path = join(root, "skills", slug);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "SKILL.md"), slug);
    }
    skill(installLocation, "preview");
    skill(installLocation, "installed");
    skill(installPath, "installed");
    skill(join(homeDir, "work/plugins/team"), "custom");
    writeFileSync(join(plugins, "known_marketplaces.json"), JSON.stringify({
      tools: { source: { source: "github", repo: "org/tools" }, installLocation },
    }));
    writeFileSync(join(plugins, "installed_plugins.json"), JSON.stringify({
      plugins: { "pkg@tools": [{ installPath, version: "1" }] },
    }));
    const initial = await service.status();
    expect(initial.skillMarketplaces).toEqual(await service.skillMarketplacesList());
    expect(initial.discoveredSkills).toHaveLength(2);
    const toggle = { id: "tools", name: "tools", kind: "github", source: "org/tools", enabled: false } as const;
    const disabled = await service.skillMarketplaceSave(toggle);
    expect(disabled).toMatchObject({ ok: true, marketplaces: [{ enabled: false, discovered: true }] });
    expect(disabled.snapshot.skillMarketplaces).toEqual(disabled.marketplaces);
    expect(disabled.snapshot.discoveredSkills).toMatchObject([{ slug: "installed", pluginId: "pkg@tools", version: "1" }]);
    expect((await service.skillsScan()).snapshot.discoveredSkills).toEqual(disabled.snapshot.discoveredSkills);
    expect((await service.skillManagedCheckUpdates()).snapshot.discoveredSkills).toEqual(disabled.snapshot.discoveredSkills);
    const failed = await service.skillMarketplaceDelete({ id: "tools" });
    expect(failed).toMatchObject({ ok: false, message: expect.any(String), marketplaces: disabled.marketplaces });
    const custom = await service.skillMarketplaceSave({ kind: "directory", source: "~/work", name: "Team", enabled: true });
    expect(custom).toMatchObject({ ok: true, marketplace: { discovered: false } });
    expect(custom.snapshot.discoveredSkills).toContainEqual(expect.objectContaining({ slug: "custom", marketplace: "Team" }));
    const removed = await service.skillMarketplaceDelete({ id: custom.marketplace!.id });
    expect(removed.ok).toBe(true);
    expect(removed.snapshot.discoveredSkills).toEqual(disabled.snapshot.discoveredSkills);
    const enabled = await service.skillMarketplaceSave({ ...toggle, enabled: true });
    expect(enabled.snapshot.discoveredSkills).toEqual(initial.discoveredSkills);
    expect(runSsh).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("adopts locally by default and preserves the original tree through sync and delete", async () => {
    const { service, runSsh } = makeService({ online: () => false });
    const originPath = join(homeDir, ".agents/skills/original");
    mkdirSync(join(originPath, ".git"), { recursive: true });
    writeFileSync(join(originPath, ".git/config"), "local history");
    writeFileSync(join(originPath, ".env"), "private");
    writeFileSync(join(originPath, "SKILL.md"), "original");
    const adopted = await service.skillAdopt({ hostId: "local", originPath, originClient: "agents", syncAfterAdopt: true });
    expect(adopted).toMatchObject({ ok: true, snapshot: { skills: [{ state: "installed", scope: "local" }] } });
    expect((await service.skillManagedDelete({ slug: "original", uninstallTargets: true })).ok).toBe(true);
    expect(readFileSync(join(originPath, "SKILL.md"), "utf8")).toBe("original");
    expect(readFileSync(join(originPath, ".git/config"), "utf8")).toBe("local history");
    expect(readFileSync(join(originPath, ".env"), "utf8")).toBe("private");
    expect(runSsh).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("pins local adoption, updates from plugin and local edits, and protects unreceipted content", async () => {
    const { service, runSsh } = makeService({ online: () => false });
    const index = join(homeDir, ".claude/plugins/installed_plugins.json");
    function installVersion(version: string) {
      const installPath = join(homeDir, ".claude/plugins/cache/pkg", version);
      const skill = join(installPath, "skills/demo");
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, "SKILL.md"), "version " + version);
      writeFileSync(index, JSON.stringify({ version: 2, plugins: { "pkg@market": [{ version, installPath }] } }));
      return skill;
    }
    const originPath = installVersion("1");
    const [candidate] = (await service.status()).discoveredSkills!;
    const request = { hostId: "local", originPath, originClient: "claude-plugin" as const, syncAfterAdopt: true };
    expect((await service.skillAdopt({ ...request, expectedDigest: "0".repeat(64) })).ok).toBe(false);
    expect((await service.skillAdopt({ ...request, originPath: homeDir })).ok).toBe(false);
    const adopted = await service.skillAdopt({ ...request, expectedDigest: candidate.digest });
    expect(adopted.ok).toBe(true);
    expect(await service.skillAdopt(request)).toMatchObject({ ok: false, message: expect.stringContaining("已存在") });
    expect(adopted.snapshot.skills[0]).toMatchObject({ state: "installed", upstream: { pluginId: "pkg@market", version: "1" } });
    expect(adopted.snapshot.discoveredSkills?.every(item => item.alreadyManaged && !item.differsFromManaged)).toBe(true);
    const latest = installVersion("2");
    const check = await service.skillManagedCheckUpdates();
    expect(check.snapshot.skills[0].upstream).toMatchObject({ upstreamUpdateAvailable: true, latestUpstreamVersion: "2" });
    expect((await service.skillManagedPull({ slug: "demo", from: "upstream", expectedDigest: candidate.digest })).ok).toBe(false);
    writeFileSync(join(latest, "SKILL.md"), "changed after check");
    expect((await service.skillManagedPull({ slug: "demo", from: "upstream" })).ok).toBe(false);
    writeFileSync(join(latest, "SKILL.md"), "version 2");
    const pulled = await service.skillManagedPull({ slug: "demo", from: "upstream" });
    expect(pulled.snapshot.skills[0]).toMatchObject({
      state: "update_available", previewSnippet: "version 2", upstream: { originPath: latest, version: "2", upstreamUpdateAvailable: false },
    });
    expect(await service.skillDistribute()).toMatchObject({ ok: true, syncedCount: 1, skippedCount: 0, failedCount: 0 });
    writeFileSync(index, "{}");
    writeFileSync(join(latest, "SKILL.md"), "unlisted");
    expect(await service.skillManagedPull({ slug: "demo", from: "upstream" })).toMatchObject({
      ok: false, snapshot: { skills: [{ previewSnippet: "version 2" }] },
    });
    const canonical = join(homeDir, ".agents/skills/demo/SKILL.md");
    writeFileSync(canonical, "user edit");
    expect(await service.skillDistribute({ slug: "demo", hostId: "local" })).toMatchObject({ ok: false, needsConfirmation: true });
    expect((await service.skillManagedPull({ slug: "demo", from: "local" })).snapshot.skills[0]).toMatchObject({
      previewSnippet: "user edit", upstream: { originPath: latest, version: "2" },
    });
    expect(await service.skillDistribute({ slug: "demo" })).toMatchObject({ ok: true, syncedCount: 1 });
    writeFileSync(canonical, "edit again");
    expect((await service.skillManagedDelete({ slug: "demo", uninstallTargets: true })).ok).toBe(false);
    expect(readFileSync(canonical, "utf8")).toBe("edit again");
    expect(await service.skillDistribute({ slug: "demo", force: true })).toMatchObject({ ok: true, syncedCount: 1 });
    expect((await service.skillManagedDelete({ slug: "demo", uninstallTargets: true })).snapshot.skills).toEqual([]);
    expect(() => readFileSync(canonical)).toThrow();
    expect(readFileSync(join(originPath, "SKILL.md"), "utf8")).toBe("version 1");
    expect(runSsh).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("scans, confirms, adopts, provisions, pulls and removes real remote trees in an isolated HOME", async () => {
    const remote = join(root, "remote home");
    const originPath = join(remote, ".codex/skills/remote-demo");
    mkdirSync(originPath, { recursive: true });
    writeFileSync(join(originPath, "SKILL.md"), "remote original");
    const runner = new ExecFileProcessRunner();
    const runSsh = vi.fn<RemoteCommandRunner["run"]>((_, argv, opts) =>
      runner.run("/usr/bin/env", [`HOME=${remote}`, ...argv], opts ?? {}));
    const { service } = makeService({ runSsh });
    const hostId = hostA.id, slug = "remote-demo";
    const request = { hostId, originClient: "codex" as const, originPath, slug, scope: "selected" as const, hostIds: [hostId] };
    expect(await service.skillAdopt(request)).toMatchObject({ ok: false, needsConfirmation: true });
    expect(runSsh).not.toHaveBeenCalled();
    const [candidate] = (await service.skillsScan({ includeRemotes: true })).snapshot.discoveredSkills!;
    expect(candidate).toMatchObject({ hostId, originPath, previewSnippet: "remote original" });
    expect((await service.status()).discoveredSkills).toEqual([candidate]);
    expect(runSsh).toHaveBeenCalledTimes(1);
    const adopted = await service.skillAdopt({ ...request, expectedDigest: candidate.digest, confirmRemote: true });
    expect(adopted).toMatchObject({ ok: true, snapshot: { skills: [{ slug, state: "not_installed" }] } });
    expect(adopted.snapshot.remoteHosts?.[0].skills?.[0]).toMatchObject({ slug, state: "not_installed", hostIds: [hostId] });
    expect((await service.skillsSyncAll()).snapshot.skills[0].state).toBe("not_installed");
    const plan = await service.remoteProvisionPlan({ hostId });
    expect(plan.skills[0]).toMatchObject({ slug, source: { kind: "managed" }, digest: candidate.digest });
    const apply = await service.remoteProvisionApply({
      hostId, expectedTargetKey: plan.targetKey, enableSharing: false, mcpClients: [], skillSlugs: [slug],
      expectedSkillDigests: { [slug]: candidate.digest }, instructionClients: [],
    });
    expect(apply.items).toMatchObject([{ category: "skill", status: "applied" }]);
    const canonical = join(remote, ".agents/skills", slug, "SKILL.md");
    expect(readFileSync(canonical, "utf8")).toBe("remote original");
    writeFileSync(canonical, "remote changes");
    runSsh.mockClear();
    for (const from of [hostId, "upstream"]) {
      expect(await service.skillManagedPull({ slug, from })).toMatchObject({ ok: false, needsConfirmation: true });
    }
    expect(runSsh).not.toHaveBeenCalled();
    expect((await service.skillManagedPull({ slug, from: hostId, confirmRemote: true })).snapshot.skills[0].previewSnippet).toBe("remote changes");
    expect(await service.skillDistribute({ slug })).toMatchObject({ syncedCount: 1, skippedCount: 1, failedCount: 0 });
    const config = await service.skillManagedUpdateConfig({ slug, scope: "local" });
    expect(config.snapshot.remoteHosts?.[0].skills?.[0].scope).toBe("local");
    expect(await service.skillDistribute()).toMatchObject({ ok: true, syncedCount: 1, skippedCount: 1 });
    writeFileSync(join(originPath, "SKILL.md"), "upstream changes");
    expect((await service.skillManagedCheckUpdates()).snapshot.skills[0].upstream?.upstreamUpdateAvailable).toBe(true);
    expect((await service.skillManagedPull({ slug, from: "upstream", confirmRemote: true })).snapshot.skills[0].previewSnippet).toBe("upstream changes");
    expect(await service.skillDistribute({ slug, hostId })).toMatchObject({ ok: true, syncedCount: 1 });
    expect(readFileSync(canonical, "utf8")).toBe("upstream changes");
    const deleted = await service.skillManagedDelete({ slug, uninstallTargets: true });
    expect(deleted.ok).toBe(true);
    expect(deleted.snapshot.discoveredSkills?.map(item => item.originPath)).toEqual([originPath]);
    expect(() => readFileSync(canonical)).toThrow();
    expect(readFileSync(join(originPath, "SKILL.md"), "utf8")).toBe("upstream changes");
  }, 30_000);

  it.skipIf(process.platform === "win32")("restricts builtin sync and checks provisioning scope for each requested slug", async () => {
    const remote = join(root, "remote");
    mkdirSync(remote);
    const runner = new ExecFileProcessRunner();
    const { service } = makeService({ runSsh: (_, argv, opts) =>
      runner.run("/usr/bin/env", ["HOME=" + remote, ...argv], opts ?? {}) });
    const slug = "private-demo", hostId = hostA.id;
    const originPath = join(homeDir, ".codex/skills", slug);
    mkdirSync(originPath, { recursive: true });
    writeFileSync(join(originPath, "SKILL.md"), "private");
    expect((await service.skillAdopt({ hostId: "local", originClient: "codex", originPath, scope: "global" })).ok).toBe(true);
    expect((await service.skillsSyncAll()).snapshot.skills[0].state).toBe("not_installed");
    expect((await service.remoteSkillsSyncAll({ hostId })).snapshot.remoteHosts?.[0].skills?.[0].state).toBe("not_installed");
    const plan = await service.remoteProvisionPlan({ hostId });
    expect(plan.skills.map(item => item.slug)).toEqual([slug]);
    const request = { hostId, enableSharing: false, mcpClients: [], instructionClients: [], skillSlugs: [slug],
      expectedTargetKey: plan.targetKey, forceSkillSlugs: [slug] };
    for (const scope of ["local", "selected"] as const) {
      await service.skillManagedUpdateConfig({ slug, scope, hostIds: ["another"] });
      expect((await service.remoteProvisionPlan({ hostId })).skills).toEqual([]);
      expect(await service.remoteProvisionApply({ ...request, allowOutOfScopeSkillSlugs: ["another"] }))
        .toMatchObject({ ok: false, items: [{ id: slug, status: "failed" }] });
    }
    const path = join(remote, ".agents/skills", slug, "SKILL.md");
    expect(() => readFileSync(path)).toThrow();
    expect(await service.remoteProvisionApply({ ...request, allowOutOfScopeSkillSlugs: [slug] }))
      .toMatchObject({ ok: true, items: [{ id: slug, status: "applied" }] });
    expect(readFileSync(path, "utf8")).toBe("private");
  }, 30_000);

  it("queues an immediate reconnect behind stale relay cleanup and coalesces the new generation", async () => {
    new RemoteShareStore(dataDir).enable(hostA);
    let finish!: (error: Error) => void;
    const ensureRelay = vi.fn<() => Promise<RemoteRelayEndpoint>>()
      .mockImplementationOnce(() => new Promise((_, reject) => { finish = reject; }))
      .mockRejectedValue(new Error("retry"));
    const { service } = makeService({ ensureRelay });
    service.onHostConnected(hostA);
    service.onHostDisconnected(hostA.id);
    service.onHostConnected(hostA);
    service.onHostConnected(hostA);
    expect(ensureRelay).toHaveBeenCalledOnce();
    finish(new Error("stale"));
    await vi.waitFor(() => expect(ensureRelay).toHaveBeenCalledTimes(2));
  });

  it.each(["disconnect", "shutdown"])("retries after cooldown without a status call and cancels on %s", async stop => {
    vi.useFakeTimers();
    try {
      new RemoteShareStore(dataDir).enable(hostA);
      const ensureRelay = vi.fn().mockRejectedValue(new Error("retry"));
      const { service } = makeService({ ensureRelay });
      service.onHostConnected(hostA);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(ensureRelay).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(ensureRelay).toHaveBeenCalledTimes(2);
      if (stop === "disconnect") service.onHostDisconnected(hostA.id);
      else service.disconnectRemotes();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ensureRelay).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === "win32")("reports shim and tool failures independently of a healthy socket", async () => {
    let failTools = false;
    const { service } = makeService({ listTools: async () => {
      if (failTools) throw new Error("lookup failed");
      return [];
    } });
    vi.spyOn(service["socket"], "start").mockResolvedValue(undefined);
    vi.spyOn(service["socket"], "status").mockReturnValue({ ready: true, socketPath: join(runtimeDir, "test.sock") });
    await service.start();
    expect(await service.mcpDiagnose()).toMatchObject({ ok: false, localSocketReady: true, shimReady: false,
      shimError: expect.any(String), toolsError: undefined });
    writeFileSync(join(root, "daemon-entry.js"), "");
    vi.spyOn(service["socket"], "start").mockResolvedValue(undefined);
    vi.spyOn(service["socket"], "status").mockReturnValue({ ready: true, socketPath: join(runtimeDir, "test.sock") });
    await service.start();
    expect(await service.mcpDiagnose()).toMatchObject({ ok: true, shimReady: true, tools: [] });
    failTools = true;
    expect(await service.mcpDiagnose()).toMatchObject({ ok: false, localSocketReady: true, shimReady: true,
      shimError: undefined, toolsError: expect.stringContaining("lookup failed") });
    rmSync(service.shimPath);
    expect(await service.mcpDiagnose()).toMatchObject({ ok: false, shimReady: false,
      shimError: expect.any(String), toolsError: expect.any(String) });
  });

  it("reconciles a persisted grant at startup, coalesces callers and backs off until explicitly retried", async () => {
    new RemoteShareStore(dataDir).enable(hostA);
    writeFileSync(join(root, "daemon-entry.js"), "");
    let fail!: (error: Error) => void;
    const ensureRelay = vi.fn<() => Promise<RemoteRelayEndpoint>>()
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockRejectedValue(new Error("unreachable"));
    const { service } = makeService({ ensureRelay });
    await service.start();
    expect(ensureRelay).toHaveBeenCalledOnce();
    service.onHostConnected(hostA);
    expect((await service.status()).remoteHosts?.[0].relayState).toBe("connecting");
    const refresh = service.status({ refreshRemotes: true });
    fail(new Error("unreachable"));
    expect((await refresh).remoteHosts?.[0]).toMatchObject({ enabled: true, relayState: "error", relayError: "unreachable" });
    await service.status();
    expect(ensureRelay).toHaveBeenCalledOnce();
    expect(await service.remoteReconnect({ hostId: hostA.id })).toMatchObject({ ok: false, message: "unreachable" });
    expect(ensureRelay).toHaveBeenCalledTimes(2);
    const later = Date.now() + 31_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await service.status();
      expect(ensureRelay).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects offline, missing, disabled and identity-mismatched hosts without granting access", async () => {
    const ensureRelay = vi.fn();
    let connected = false;
    new RemoteShareStore(dataDir).enable({ ...hostA, address: "old-address" });
    const { service } = makeService({ ensureRelay, online: () => connected });
    expect(await service.remoteReconnect({ hostId: "unknown" })).toMatchObject({ ok: false });
    expect(await service.remoteReconnect({ hostId: hostA.id })).toMatchObject({ ok: false, message: expect.stringContaining("离线") });
    connected = true;
    expect(await service.remoteReconnect({ hostId: hostA.id })).toMatchObject({ ok: false, message: expect.stringContaining("开启") });
    expect(ensureRelay).not.toHaveBeenCalled();
  });

  it("builds one catalog for the local view and every host in a refresh", async () => {
    const hosts = Array.from({ length: 6 }, (_, i) => ({ ...hostA, id: "host-" + i }));
    const probe = vi.fn(async () => okProbe);
    const { service } = makeService({ hosts, probeReadOnly: probe });
    const catalog = vi.spyOn(service["options"].plugins, "enabledKeys");
    await service.status({ refreshRemotes: true });
    expect(catalog).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledTimes(hosts.length);
    for (const host of hosts) service.onHostRemoved(host.id);
    expect(service["remoteGenerations"].size).toBe(0);
    expect(service["remoteProbeSeq"].size).toBe(0);
  });

  it("shares matching host refreshes but supersedes one invalidated by a placement check", async () => {
    let firstSignal: AbortSignal | undefined;
    const probe = vi.fn(async (_host: HostRecord, signal?: AbortSignal) => {
      if (firstSignal) return { ...okProbe, arch: "arm64" };
      firstSignal = signal;
      return new Promise<RemoteMcpProbeSummary>(() => {});
    });
    const { service } = makeService({ probeReadOnly: probe });
    const initial = service["refreshHost"](hostA, []);
    const duplicate = service["refreshHost"](hostA, []);
    expect(probe).toHaveBeenCalledOnce();
    await service["refreshSkillPlacements"](hostA, []);
    const fresh = service["refreshHost"](hostA, []);
    expect(firstSignal?.aborted).toBe(true);
    await Promise.all([initial, duplicate, fresh]);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(service["remoteProbes"].get(hostA.id)?.arch).toBe("arm64");
    expect(service["refreshes"].size).toBe(0);
  });

  it("does not probe a reused ID when host removal interrupts preflight catalog loading", async () => {
    const probe = vi.fn(async () => okProbe);
    const { service, runSsh } = makeService({ probeReadOnly: probe });
    const load = vi.spyOn(service["managed"], "loadAssets").mockImplementationOnce(() => new Promise(() => {}));
    const plan = service.remoteProvisionPlan({ hostId: hostA.id });
    expect(load).toHaveBeenCalledOnce();
    service.onHostRemoved(hostA.id);
    expect(load.mock.calls[0]![0]?.aborted).toBe(true);
    expect(await plan).toMatchObject({ ok: false });
    expect(probe).not.toHaveBeenCalled();
    expect(runSsh).not.toHaveBeenCalled();
    expect(service["remoteGenerations"].has(hostA.id)).toBe(false);
  });

  it("loads the preflight catalog once and cancels every read-only check on an identity change", async () => {
    const signals: AbortSignal[] = [];
    const stall = (signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      return new Promise<never>(() => {});
    };
    const { service } = makeService({
      runSsh: (_host, _argv, options) => stall(options?.signal),
      probeReadOnly: (_host, signal?: AbortSignal) => stall(signal),
    });
    const catalog = vi.spyOn(service["options"].plugins, "enabledKeys");
    const plan = service.remoteProvisionPlan({ hostId: hostA.id });
    await vi.waitFor(() => expect(signals).toHaveLength(4));
    service.onHostIdentityChanged({ ...hostA, address: "new-address" });
    expect(await plan).toMatchObject({ ok: false });
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(catalog).toHaveBeenCalledOnce();
    expect(service["remoteProbes"].size).toBe(0);
  });

  it("preserves local and remote skills and runs unrelated checks when the catalog times out", async () => {
    const { service, runSsh } = makeService({});
    const known: LocalSkillAssetStatus = {
      slug: "existing", name: "existing", nameEn: "", description: "", descriptionEn: "",
      source: { kind: "builtin", pluginKey: "test" }, requiresTools: [], remoteSupported: true,
      state: "installed", needsWritePermission: false, placements: [],
    };
    service["lastLocalSkills"] = [known];
    service["remoteSkills"].set(hostA.id, [known]);
    const load = vi.spyOn(service["managed"], "loadAssets").mockImplementationOnce(() => new Promise(() => {}));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const refreshing = service.status({ refreshRemotes: true });
      await vi.advanceTimersByTimeAsync(8_001);
      const snapshot = await refreshing;
      expect(load).toHaveBeenCalledOnce();
      expect(load.mock.calls[0]![0]?.aborted).toBe(true);
      expect(snapshot.skills).toEqual([known]);
      expect(snapshot.remoteHosts?.[0]).toMatchObject({ skills: [known], probe: { os: "Linux" } });
      expect(runSsh).toHaveBeenCalledTimes(3); // MCP, instructions, independent skill discovery
    } finally {
      vi.useRealTimers();
      warning.mockRestore();
    }
  });

  it("cancels in-flight checks on host removal, including the daemon probe, and fences a reused ID", async () => {
    const signals: AbortSignal[] = [];
    const stall = (signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      return new Promise<never>(() => {});
    };
    const { service } = makeService({
      runSsh: (_host, _argv, options) => stall(options?.signal),
      probeReadOnly: (_host, signal?: AbortSignal) => stall(signal),
    });
    const refresh = service.status({ refreshRemotes: true });
    await vi.waitFor(() => expect(signals.length).toBe(5));
    const generation = service["remoteGeneration"](hostA.id);
    service.onHostRemoved(hostA.id);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(service["remoteGeneration"](hostA.id)).not.toEqual(generation);
    await refresh;
    expect(service["remoteProbes"].size).toBe(0);
  });

  it("bounds a stalled refresh and preserves the completed checks", async () => {
    const probe = vi.fn(async () => okProbe);
    const signals: AbortSignal[] = [];
    const { service } = makeService({
      probeReadOnly: probe,
      runSsh: (_host, _argv, options) => {
        if (options?.signal) signals.push(options.signal);
        return new Promise(() => {});
      },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const refresh = service.status({ refreshRemotes: true });
      await vi.advanceTimersByTimeAsync(8_001);
      expect(probe).toHaveBeenCalledOnce();
      expect(signals).toHaveLength(4);
      expect(signals.every(signal => signal.aborted)).toBe(true);
      const snapshot = await refresh;
      expect(snapshot.remoteHosts?.[0].probe?.os).toBe("Linux");
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === "win32")("refreshes an unchecked host read-only, including agy, and caches its snapshot", async () => {
    const remote = join(root, "remote");
    mkdirSync(join(remote, ".gemini/antigravity-cli"), { recursive: true });
    const runSsh = vi.fn(async (_host: HostRecord, args: readonly string[]) => ({
      ...await promisify(execFile)(args[0], args.slice(1), { env: { HOME: remote, PATH: "/bin:/usr/bin" } }), exitCode: 0,
    }));
    const { service } = makeService({ runSsh });
    await service.customMcpSave({ name: "docs", scope: "global", clients: ["agy"], enabled: true, transport: "stdio", command: "docs" });
    expect((await service.status()).remoteHosts?.[0].probe).toBeUndefined();
    expect(runSsh).not.toHaveBeenCalled();
    const snapshot = await service.status({ refreshRemotes: true });
    const checked = snapshot.remoteHosts![0];
    expect(runSsh).toHaveBeenCalledTimes(4);
    expect(runSsh.mock.calls.some(([, args]) => args.includes("moshi-read-skills"))).toBe(true);
    expect(checked.probe?.agyDetected).toBe(true);
    expect(checked.mcpTargets[2]).toMatchObject({ client: "agy", state: "not_installed" });
    expect(checked.skills).toEqual([]);
    expect(checked.instructions?.[2]).toMatchObject({ client: "agy", filePath: join(remote, ".gemini/config/GEMINI.md") });
    expect(snapshot.customMcpCatalog?.targets[1]).toMatchObject({ hostId: hostA.id, state: "not_installed" });
    expect(readdirSync(remote, { recursive: true })).toEqual([".gemini", ".gemini/antigravity-cli"]);
    runSsh.mockClear();
    expect((await service.status()).remoteHosts?.[0]).toEqual(checked);
    expect(runSsh).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("reconnects without changing the grant and diagnoses tools through the actual proxy protocol", async () => {
    new RemoteShareStore(dataDir).enable(hostA);
    const socketPath = join(root, "d.sock");
    const proxyPath = join(root, "p.sock");
    const tokenPath = join(root, "daemon.token");
    writeFileSync(tokenPath, "test");
    writeFileSync(join(root, "daemon-entry.js"), "");
    const daemon = await startFakeDaemon(socketPath, "reverse-mcp", proxyPath);
    const proxy = createServer(socket => {
      socket.setEncoding("utf8");
      socket.on("data", chunk => {
        const message = JSON.parse(String(chunk));
        if (message.kind === "subscribe") {
          socket.write(JSON.stringify({ v: 1, kind: "ready", profile: message.profile }) + "\n");
        } else if (message.payload?.method === "tools/list") {
          socket.end(JSON.stringify({ v: 1, kind: "rpc_result", id: message.id, payload: { result: { tools: [{ name: "remote" }] } } }) + "\n");
        }
      });
    });
    await new Promise<void>(resolve => proxy.listen(proxyPath, resolve));
    closers.push(daemon.close, () => new Promise<void>(resolve => proxy.close(() => resolve())));
    const ensureRelay = vi.fn(async (): Promise<RemoteRelayEndpoint> => ({
      socketPath, tokenPath, runtimeDir, daemonVersion: "0.15.0", engine: "rust", relayOnly: true,
    }));
    const { service } = makeService({
      ensureRelay,
      listTools: async () => [{ name: "read", description: "lookup", annotations: { readOnlyHint: true } },
        { name: "write", annotations: { readOnlyHint: false }, inputSchema: { hidden: true } }],
      runSsh: async (_, argv) => {
        if (!argv.includes("moshi-check-relay")) return { exitCode: 1, stdout: "", stderr: "" };
        return { ...await promisify(execFile)(argv[0], argv.slice(1)), exitCode: 0 };
      },
    });
    await service.start();
    const first = (await service.status({ refreshRemotes: true })).remoteHosts![0];
    expect(first.relayState).toBe("connected");
    const result = await service.remoteReconnect({ hostId: hostA.id });
    expect(result.ok).toBe(true);
    expect(result.snapshot.remoteHosts?.[0]).toMatchObject({ relayState: "connected", grantEpoch: first.grantEpoch });
    expect(ensureRelay).toHaveBeenLastCalledWith(hostA, { refresh: true, upgrade: false });
    const diagnostic = await service.mcpDiagnose();
    expect(diagnostic.ok).toBe(true);
    expect(diagnostic.tools).toEqual([{ name: "read", description: "lookup", writeAction: false }, { name: "write", writeAction: true }]);
    expect(diagnostic.remotes[0]).toMatchObject({ hostId: hostA.id, toolCount: 1, latencyMs: expect.any(Number) });
  });

  it("recovers from upgrade_required without deadlocking: first enable reverts enabled=false, second enable passes upgrade=true", async () => {
    const oldSock = join(root, "old.sock");
    const newSock = join(root, "new.sock");
    const tokenPath = join(root, "daemon.token");
    writeFileSync(tokenPath, "tok-secret\n", "utf8");
    const oldDaemon = await startFakeDaemon(oldSock, "old-daemon");
    const newDaemon = await startFakeDaemon(newSock, "reverse-mcp");
    closers.push(oldDaemon.close, newDaemon.close);

    const ensureRelay = vi.fn(async (_host: HostRecord, opts?: { upgrade?: boolean }): Promise<RemoteRelayEndpoint> => ({
      socketPath: opts?.upgrade ? newSock : oldSock,
      tokenPath,
      runtimeDir: "/home/alice/.moshi/daemon/run",
      daemonVersion: opts?.upgrade ? "0.15.0" : "0.14.0",
      engine: "rust",
      relayOnly: Boolean(opts?.upgrade),
      execPath: "/home/alice/.moshi/daemon/moshi-daemon",
      remoteHome: "/home/alice",
    }));

    const { service } = makeService({ ensureRelay });

    const first = await service.remoteEnable({ hostId: hostA.id });
    expect(first.ok).toBe(false);
    expect(first.snapshot.remoteHosts?.[0]).toMatchObject({
      hostId: hostA.id,
      enabled: false,
      relayState: "upgrade_required",
    });

    const second = await service.remoteEnable({ hostId: hostA.id });
    expect(second.ok).toBe(true);
    expect(ensureRelay).toHaveBeenNthCalledWith(1, hostA, { upgrade: false });
    expect(ensureRelay).toHaveBeenNthCalledWith(2, hostA, { upgrade: true });
    expect(second.snapshot.remoteHosts?.[0]).toMatchObject({
      hostId: hostA.id,
      enabled: true,
      relayState: "connected",
    });
  });

  it("aborts in-flight remoteEnable when onHostDisconnected fires during ensureRelay and releases the relay", async () => {
    let resolveRelay!: (ep: RemoteRelayEndpoint) => void;
    const ensureRelay = vi.fn(
      () =>
        new Promise<RemoteRelayEndpoint>((resolve) => {
          resolveRelay = resolve;
        }),
    );
    const releaseRelay = vi.fn();
    const runSsh = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
    const { service } = makeService({ ensureRelay, releaseRelay, runSsh });

    const pending = service.remoteEnable({ hostId: hostA.id });
    await vi.waitFor(() => expect(ensureRelay).toHaveBeenCalledTimes(1));

    // Disconnect host while ensureRelay is still awaiting
    service.onHostDisconnected(hostA.id);
    resolveRelay({
      socketPath: join(root, "never.sock"),
      tokenPath: join(root, "never.token"),
      runtimeDir: "/home/alice/.moshi/daemon/run",
      daemonVersion: "0.15.0",
      engine: "rust",
      relayOnly: true,
      execPath: "/home/alice/.moshi/daemon/moshi-daemon",
      remoteHome: "/home/alice",
    });

    const result = await pending;
    expect(result.ok).toBe(false);
    expect(releaseRelay).toHaveBeenCalledWith(hostA.id);
    // Remote shim must NOT have been installed after disconnect
    expect(runSsh).not.toHaveBeenCalled();
  });

  it("rolls back enabled state on ensureRelay error, rejects policy updates on disabled hosts, and rejects CLI install before sharing is enabled", async () => {
    const releaseRelay = vi.fn();
    const { service } = makeService({
      ensureRelay: async () => {
        throw new Error("SSH unreachable");
      },
      releaseRelay,
    });

    const cliBeforeEnable = await service.remoteMcpInstall({ hostId: hostA.id, client: "claude" });
    expect(cliBeforeEnable.ok).toBe(false);
    expect(cliBeforeEnable.message).toMatch(/先为该主机开启知识库共享/u);

    const failedEnable = await service.remoteEnable({ hostId: hostA.id });
    expect(failedEnable.ok).toBe(false);
    expect(failedEnable.snapshot.remoteHosts?.[0]?.enabled).toBe(false);
    expect(releaseRelay).toHaveBeenCalledWith(hostA.id);

    const policyOnDisabled = await service.remoteUpdatePolicy({ hostId: hostA.id, allowWrite: true });
    expect(policyOnDisabled.ok).toBe(false);
  });

  it("ignores out-of-order stale remoteProbe responses", async () => {
    let resolveFirst!: (probe: RemoteMcpProbeSummary) => void;
    let calls = 0;
    const probeReadOnly = vi.fn(async (): Promise<RemoteMcpProbeSummary> => {
      calls += 1;
      if (calls === 1) {
        return await new Promise<RemoteMcpProbeSummary>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return { ...okProbe, arch: "arm64" };
    });

    const { service } = makeService({ probeReadOnly });
    const firstPromise = service.remoteProbe({ hostId: hostA.id });
    const secondResult = await service.remoteProbe({ hostId: hostA.id });
    expect(secondResult.snapshot.remoteHosts?.[0]?.probe?.arch).toBe("arm64");

    resolveFirst({ ...okProbe, arch: "x64" });
    const firstResult = await firstPromise;
    expect(firstResult.snapshot.remoteHosts?.[0]?.probe?.arch).toBe("arm64");
  });

  it("saves global instructions, previews and syncs local targets, and respects remote provision plan & apply receipts", async () => {
    const { service } = makeService({
      ensureRelay: async () => {
        throw new Error("SSH unreachable");
      },
    });

    const saved = await service.instructionsSave({
      placement: "bottom",
      common: "Always verify tests before finishing.",
      byClient: { claude: "Prefer concise diffs.", agy: "Antigravity rule" },
      byHostClient: { local: { agy: "Local rule" } },
    });
    expect(saved.ok).toBe(true);
    expect(saved.snapshot.instructions?.common).toBe("Always verify tests before finishing.");
    expect(saved.snapshot.localInstructions?.map((item) => item.state)).toEqual(["not_installed", "not_installed", "not_installed"]);

    const preview = await service.instructionPreview({ hostId: "local", targetId: "local:claude:default" });
    expect(preview.ok).toBe(true);
    expect(preview.composedBody).toContain("Always verify tests before finishing.");
    expect(preview.composedBody).toContain("Prefer concise diffs.");

    const synced = await service.instructionsSyncLocal();
    expect(synced.ok).toBe(true);
    expect(synced.snapshot.localInstructions?.map((item) => item.state)).toEqual(["installed", "installed", "installed"]);

    expect(readFileSync(join(homeDir, ".gemini/config/GEMINI.md"), "utf8")).toContain("Antigravity rule\n\nLocal rule");
    const removed = await service.instructionRemove({ hostId: "local", targetId: "local:claude:default" });
    expect(removed.ok).toBe(true);
    expect(removed.snapshot.localInstructions?.find((item) => item.targetId === "local:claude:default")?.state).toBe("not_installed");

    // Provision plan is read-only and reports hasInstructionsContent
    const plan = await service.remoteProvisionPlan({ hostId: hostA.id });
    expect(plan.ok).toBe(true);
    expect(plan.hasInstructionsContent).toBe(true);

    // Provision apply skips MCP when relay fails to enable
    const apply = await service.remoteProvisionApply({
      hostId: hostA.id,
      enableSharing: true,
      mcpClients: ["claude"],
      skillSlugs: [],
      instructionClients: [],
    });
    expect(apply.ok).toBe(false);
    expect(apply.items).toEqual([
      expect.objectContaining({ category: "relay", status: "failed" }),
      expect.objectContaining({ category: "mcp", id: "claude", status: "skipped" }),
    ]);
  });

  it("rejects remoteProvisionApply when expectedTargetKey does not match the current host identity", async () => {
    const ensureRelay = vi.fn();
    const { service, runSsh } = makeService({ ensureRelay });
    const rejected = await service.remoteProvisionApply({
      hostId: hostA.id,
      expectedTargetKey: "10.0.0.99:22:other",
      enableSharing: true,
      mcpClients: ["claude"],
      skillSlugs: [],
      instructionClients: [],
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.items).toEqual([]);
    expect(ensureRelay).not.toHaveBeenCalled();
    expect(runSsh).not.toHaveBeenCalled();
  });

  it("ignores late onHostConnected calls after disconnectRemotes begins shutdown", async () => {
    const ensureRelay = vi.fn();
    const { service } = makeService({ ensureRelay });
    await service.disconnectRemotes();
    service.onHostConnected(hostA);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ensureRelay).not.toHaveBeenCalled();
  });

  it("auto-falls back once to an independent relay when an already-authorized host hits upgrade_required during reconnect", async () => {
    new RemoteShareStore(dataDir).enable(hostA);
    const oldSock = join(root, "auto-old.sock");
    const newSock = join(root, "auto-new.sock");
    const tokenPath = join(root, "auto-daemon.token");
    writeFileSync(tokenPath, "tok-secret\n", "utf8");
    const oldDaemon = await startFakeDaemon(oldSock, "old-daemon");
    const newDaemon = await startFakeDaemon(newSock, "reverse-mcp");
    closers.push(oldDaemon.close, newDaemon.close);

    const ensureRelay = vi.fn(async (_host: HostRecord, opts?: { upgrade?: boolean; refresh?: boolean }): Promise<RemoteRelayEndpoint> => ({
      socketPath: opts?.upgrade ? newSock : oldSock,
      tokenPath,
      runtimeDir: "/home/alice/.moshi/daemon/run",
      daemonVersion: opts?.upgrade ? "0.21.3" : "0.14.0",
      engine: "rust",
      relayOnly: Boolean(opts?.upgrade),
      execPath: "/home/alice/.moshi/daemon/moshi-daemon",
      remoteHome: "/home/alice",
    }));

    const { service } = makeService({ ensureRelay });
    service.onHostConnected(hostA);

    await vi.waitFor(async () => {
      const snap = await service.status();
      expect(snap.remoteHosts?.[0]).toMatchObject({ enabled: true, relayState: "connected" });
    });
    expect(ensureRelay).toHaveBeenNthCalledWith(1, hostA, { upgrade: false });
    expect(ensureRelay).toHaveBeenNthCalledWith(2, hostA, { upgrade: true, refresh: true });
  });

  it("refreshes a cached endpoint missing execPath before writing remote MCP config", async () => {
    new RemoteShareStore(dataDir).enable(hostA);
    const sock = join(root, "meta.sock");
    const tokenPath = join(root, "meta.token");
    writeFileSync(tokenPath, "tok-secret\n", "utf8");
    const daemon = await startFakeDaemon(sock, "reverse-mcp");
    closers.push(daemon.close);

    const ensureRelay = vi.fn(async (_host: HostRecord, opts?: { refresh?: boolean }): Promise<RemoteRelayEndpoint> => ({
      socketPath: sock,
      tokenPath,
      runtimeDir: "/home/alice/.moshi/daemon/run",
      daemonVersion: "0.21.2",
      engine: "rust",
      relayOnly: Boolean(opts?.refresh),
      ...(opts?.refresh ? { execPath: "/home/alice/.moshi/daemon/moshi-daemon", remoteHome: "/home/alice" } : {}),
    }));
    const runSsh = vi.fn(async () => ({ stdout: "HOME=/home/alice\nSTATUS=written\n", stderr: "", exitCode: 0 }));
    const { service } = makeService({ ensureRelay, runSsh });

    service.onHostConnected(hostA);
    await vi.waitFor(async () => {
      expect((await service.status()).remoteHosts?.[0]?.relayState).toBe("connected");
    });
    // Cached endpoint from initial connect lacked execPath; remoteMcpInstall must refresh it instead of rejecting.
    await service.remoteMcpInstall({ hostId: hostA.id, client: "claude" });
    expect(ensureRelay).toHaveBeenCalledWith(hostA, { refresh: true });
  });

  it("reconnects without bumping grantEpoch when remoteProvisionApply runs on an enabled but disconnected host", async () => {
    const initialGrant = new RemoteShareStore(dataDir).enable(hostA);
    expect(initialGrant.ok).toBe(true);
    const initialEpoch = initialGrant.ok ? initialGrant.record.grantEpoch : 0;
    const sock = join(root, "prov-reconn.sock");
    const tokenPath = join(root, "prov-reconn.token");
    writeFileSync(tokenPath, "tok-secret\n", "utf8");
    const daemon = await startFakeDaemon(sock, "reverse-mcp");
    closers.push(daemon.close);

    const ensureRelay = vi.fn(async (): Promise<RemoteRelayEndpoint> => ({
      socketPath: sock,
      tokenPath,
      runtimeDir: "/home/alice/.moshi/daemon/run",
      daemonVersion: "0.21.3",
      engine: "rust",
      relayOnly: true,
      execPath: "/home/alice/.moshi/daemon/moshi-daemon",
      remoteHome: "/home/alice",
    }));
    const { service } = makeService({ ensureRelay });
    const apply = await service.remoteProvisionApply({
      hostId: hostA.id,
      enableSharing: true,
      mcpClients: [],
      skillSlugs: [],
      instructionClients: [],
    });
    expect(apply.ok).toBe(true);
    expect(apply.items).toEqual([expect.objectContaining({ category: "relay", status: "applied" })]);
    expect(apply.snapshot.remoteHosts?.[0]).toMatchObject({
      enabled: true,
      relayState: "connected",
      grantEpoch: initialEpoch,
    });
  });
});
