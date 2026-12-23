import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentLaunchDefaults } from "../../shared/agent-launch-defaults";
import type { AgentCliUpdateAgent, AgentCliUpdateSnapshot } from "../../shared/agent-cli-update";
import type { HostRecord, HostSnapshot } from "../../shared/contracts";
import { agentCliUpdateEntry, compareSemver } from "./agent-cli-update-registry";
import { AgentCliUpdateService } from "./AgentCliUpdateService";
import type { AgentCliProbeProvider, AgentCliUpdateRegistryEntry, DiscoveredAgentCli, LatestReleaseProvider } from "./types";
import { buildSafeDiagnostic, type AgentCliUpdaterOptions, type AgentCliUpdaterResult } from "./updater-runner";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function host(id: string, address = id): HostRecord {
  return {
    id, displayName: id, address, username: "dev", sshPort: 22, authKind: "ssh-agent",
    preferredTransport: "ssh", createdAt: "", updatedAt: "",
  };
}

function cli(agent: AgentCliUpdateAgent, fields: Partial<DiscoveredAgentCli> = {}): DiscoveredAgentCli {
  return {
    agent, command: agent, programPath: `/bin/${agent}`, realPath: `/bin/${agent}`,
    canonicalTarget: `/bin/${agent}`, stamp: "stamp", installId: `install:${agent}`, installedVersion: "1",
    ...fields,
  };
}

const exitZero: AgentCliUpdaterResult = { ok: true, exitCode: 0, disconnected: false, output: "" };
const disconnected: AgentCliUpdaterResult = {
  ok: false, exitCode: null, disconnected: true, output: "API_TOKEN=private", diagnostic: buildSafeDiagnostic({ disconnected: true }),
};
const liveServices: AgentCliUpdateService[] = [];
afterEach(() => {
  for (const service of liveServices.splice(0)) service.dispose();
  vi.useRealTimers();
});

function fixture(entries: Record<string, DiscoveredAgentCli[]> = { local: [cli("codex")], remote: [cli("codex")] }) {
  const data = new Map(Object.entries(entries));
  const hosts = Object.keys(entries).map((id) => host(id));
  const probeHost = vi.fn<AgentCliProbeProvider["probeHost"]>(async (target, connectionKey, options) => ({
    hostId: target.id, connectionKey, probedAt: "",
    discovered: (data.get(target.id) ?? []).filter((item) =>
      (!options?.agents || options.agents.includes(item.agent)) && !options?.skipAgents?.has(item.agent)).map((item) => ({ ...item })),
  }));
  const probe = { probeHost, invalidateVersionCache: vi.fn(), forgetHost: vi.fn() };
  const getLatest = vi.fn<LatestReleaseProvider["getLatest"]>(async () => ({ version: "2", stale: false }));
  const runner = vi.fn(async (_options: Omit<AgentCliUpdaterOptions, "remoteSpawner">): Promise<AgentCliUpdaterResult> => exitZero);
  const defaults: AgentLaunchDefaults = { agents: {} };
  const onLocalCliUpdated = vi.fn();
  const registryEntry = vi.fn((agent: AgentCliUpdateAgent): AgentCliUpdateRegistryEntry => ({
    agent, command: agent, latestSource: () => ({ kind: "npm", package: agent }),
    planUpdate: () => ({
      runnable: true, channel: "npm", args: ["update"], displayCommand: `${agent} update`,
    }),
    detectDeferredRestart: agent === "kimi" ? (output) => output.includes("staged") : undefined,
  }));
  const service = new AgentCliUpdateService({
    hosts: () => hosts,
    isLocal: (target) => target.id === "local",
    hostConnectionKey: (target) => target.address,
    probe, latestRelease: { getLatest }, registryEntry, runner,
    launchDefaults: () => defaults,
    compareVersion: (left, right) => Number(left) - Number(right),
    onLocalCliUpdated,
  });
  liveServices.push(service);
  return { service, hosts, data, probe, getLatest, runner, defaults, onLocalCliUpdated, registryEntry };
}

function state(service: AgentCliUpdateService, hostId = "local") {
  return service.getState().hosts.find((item) => item.hostId === hostId)!;
}

function observed(host: HostRecord, runtimeState: HostSnapshot["runtimeState"]): HostSnapshot {
  return { host, runtimeState, sessions: [] };
}

describe("AgentCliUpdateService checks", () => {
  it("coalesces concurrent checks, honors both cooldowns and force, and skips command overrides", async () => {
    vi.useFakeTimers();
    const { service, probe, defaults, getLatest } = fixture({ local: [cli("codex"), cli("claude")] });
    defaults.agents.claude = { commandOverride: "/custom/claude" };
    const check = service.check({ hostId: "local" });
    expect(service.check({ hostId: "local", force: true })).toBe(check);
    await check;
    expect(state(service).updates.map((update) => update.agent)).toEqual(["codex"]);
    expect(probe.probeHost.mock.calls[0][2]?.skipAgents).toEqual(new Set(["claude"]));
    await vi.advanceTimersByTimeAsync(10_000);
    await service.check({ hostId: "local" });
    expect(probe.probeHost).toHaveBeenCalledTimes(1);
    await service.check({ hostId: "local", shortCooldown: true });
    expect(probe.probeHost).toHaveBeenCalledTimes(2);
    await service.check({ hostId: "local", force: true });
    expect(getLatest).toHaveBeenLastCalledWith({ kind: "npm", package: "codex" }, { bypassCooldown: true });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await service.check({ hostId: "local" });
    expect(probe.probeHost).toHaveBeenCalledTimes(4);
  });

  it("keeps known updates marked stale on upstream failure and removes the stale flag after recovery", async () => {
    const { service, getLatest } = fixture();
    await service.check({ hostId: "local" });
    getLatest.mockRejectedValueOnce(new Error("offline"));
    await service.check({ hostId: "local", force: true });
    expect(state(service)).toMatchObject({ stale: true, updates: [{ latestVersion: "2", stale: true }] });
    await service.check({ hostId: "local", force: true });
    expect(state(service).stale).toBeUndefined();
    expect(state(service).updates[0].stale).toBeUndefined();
  });

  it("isolates a new connection from an old in-flight check and a removed host", async () => {
    const { service, hosts, probe, data } = fixture();
    const old = deferred<Awaited<ReturnType<AgentCliProbeProvider["probeHost"]>>>();
    probe.probeHost.mockImplementationOnce(() => old.promise);
    const first = service.check({ hostId: "local" });
    await vi.waitFor(() => expect(probe.probeHost).toHaveBeenCalledTimes(1));
    hosts[0] = host("local", "replacement");
    data.set("local", [cli("claude")]);
    service.onHostChanged("local");
    await service.check({ hostId: "local" });
    old.resolve({ hostId: "local", connectionKey: "local", discovered: [cli("codex")], probedAt: "" });
    await first;
    expect(state(service).updates.map((item) => item.agent)).toEqual(["claude"]);
    expect(probe.forgetHost).toHaveBeenCalledWith("local");
    hosts.shift();
    service.onHostRemoved("local");
    expect(service.getState().hosts.map((target) => target.hostId)).toEqual(["remote"]);
    expect(probe.forgetHost).toHaveBeenCalledWith("replacement");
  });

  it("delays new online checks, retains timers while syncing, and cancels on offline or dispose", async () => {
    vi.useFakeTimers();
    const { service, hosts, probe } = fixture();
    const [local, remote] = hosts;
    service.observeHosts([observed(local, "syncing"), observed(remote, "online")]);
    await vi.advanceTimersByTimeAsync(9_000);
    service.observeHosts([observed(local, "online"), observed(remote, "offline")]);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(probe.probeHost).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(probe.probeHost).toHaveBeenCalledTimes(1);
    expect(probe.probeHost.mock.calls[0][0].id).toBe("local");
    service.observeHosts([observed(local, "online"), observed(remote, "syncing")]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(probe.probeHost).toHaveBeenCalledTimes(1);
    service.observeHosts([observed(local, "online"), observed(remote, "online")]);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(probe.probeHost).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(probe.probeHost.mock.calls[1][0].id).toBe("remote");
    service.observeHosts([observed(remote, "offline")]);
    service.observeHosts([observed(remote, "online")]);
    service.dispose();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(probe.probeHost).toHaveBeenCalledTimes(2);
  });
});

describe("AgentCliUpdateService execution", () => {
  it("checks expected identity before queuing and detects drift by probing again under the lock", async () => {
    const { service, data, runner, probe } = fixture();
    await service.check({ hostId: "local" });
    await expect(service.runUpdate({ hostId: "local", agentId: "codex", expectedInstallId: "wrong" }))
      .resolves.toMatchObject({ diagnostic: { category: "install-changed" } });
    expect(probe.probeHost).toHaveBeenCalledTimes(1);
    data.set("local", [cli("codex", { installId: "replacement" })]);
    await expect(service.runUpdate({ hostId: "local", agentId: "codex", expectedInstallId: "install:codex" }))
      .resolves.toMatchObject({ diagnostic: { category: "install-changed" } });
    expect(probe.probeHost.mock.calls[1][2]?.agents).toEqual(["codex"]);
    expect(runner).not.toHaveBeenCalled();
  });

  it("serializes aliases and delays discovery until all running installations settle", async () => {
    const target = "/same/install";
    const { service, data, runner, probe } = fixture({
      local: [cli("codex", { canonicalTarget: target }), cli("claude", { canonicalTarget: target })],
    });
    await service.check({ hostId: "local" });
    const first = deferred<AgentCliUpdaterResult>();
    runner.mockImplementationOnce(() => first.promise);
    const a = service.runUpdate({ hostId: "local", agentId: "codex" });
    const b = service.runUpdate({ hostId: "local", agentId: "claude" });
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
    expect(state(service).runs).toMatchObject({ codex: { phase: "running" }, claude: { phase: "queued" } });
    const refresh = service.check({ hostId: "local", force: true });
    await new Promise(setImmediate);
    expect(probe.probeHost).toHaveBeenCalledTimes(2);
    expect(service.activeUpdateCount()).toBe(2);
    data.set("local", data.get("local")!.map((item) => ({ ...item, installedVersion: "2" })));
    first.resolve(exitZero);
    await expect(a).resolves.toMatchObject({ outcome: "applied" });
    await expect(b).resolves.toMatchObject({ outcome: "applied" });
    await refresh;
    expect(runner).toHaveBeenCalledTimes(1);
    expect(service.activeUpdateCount()).toBe(0);
  });

  it("runs the verified launcher and recognizes a native version symlink swap", async () => {
    const launcher = "/home/dev/.local/bin/claude";
    const versionedCli = (version: string) => {
      const path = "/home/dev/.local/share/claude/versions/" + version;
      return cli("claude", {
        programPath: launcher, realPath: path, canonicalTarget: path,
        installedVersion: version, installId: "claude:" + version,
      });
    };
    const { service, data, runner, onLocalCliUpdated } = fixture({ local: [versionedCli("1")] });
    await service.check({ hostId: "local" });
    runner.mockImplementation(async (options) => {
      expect(options.argv).toEqual([launcher, "update"]);
      data.set("local", [versionedCli("2")]);
      return exitZero;
    });
    await expect(service.runUpdate({ hostId: "local", agentId: "claude" })).resolves.toMatchObject({ outcome: "applied" });
    expect(onLocalCliUpdated).toHaveBeenCalledWith("claude");
  });

  it("runs at most three installations per connection and uses independent slots on another host", async () => {
    const { service, runner } = fixture({
      local: [cli("codex"), cli("claude"), cli("opencode"), cli("kimi")],
      remote: [cli("codex")],
    });
    const pause = deferred<AgentCliUpdaterResult>();
    runner.mockImplementation(() => pause.promise);
    await Promise.all([service.check({ hostId: "local" }), service.check({ hostId: "remote" })]);
    const batch = service.runAll();
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(4));
    expect(service.activeUpdateCount()).toBe(5);
    expect(runner.mock.calls.filter(([request]) => request.host.id === "local")).toHaveLength(3);
    expect(Object.values(state(service).runs).filter((item) => item.phase === "queued")).toHaveLength(1);
    pause.resolve(exitZero);
    expect(await batch).toHaveLength(5);
    expect(runner).toHaveBeenCalledTimes(5);
    expect(service.activeUpdateCount()).toBe(0);
  });

  it("uses the same lock for distinct host ids with the same connection key", async () => {
    const { service, hosts, runner } = fixture({ remote: [cli("codex")], twin: [cli("claude", { canonicalTarget: "/bin/codex" })] });
    hosts[1].address = hosts[0].address;
    await Promise.all([service.check({ hostId: "remote" }), service.check({ hostId: "twin" })]);
    const pause = deferred<AgentCliUpdaterResult>();
    runner.mockImplementationOnce(() => pause.promise);
    const batch = service.runAll();
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
    expect(state(service, "twin").runs.claude?.phase).toBe("queued");
    pause.resolve(exitZero);
    await batch;
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("verifies applied, pending-restart, still-outdated and unknown and refreshes local models only on applied", async () => {
    const { service, data, runner, onLocalCliUpdated, probe } = fixture({
      local: [cli("codex"), cli("kimi"), cli("claude")], remote: [cli("codex"), cli("claude")],
    });
    await Promise.all([service.check({ hostId: "local" }), service.check({ hostId: "remote" })]);
    runner.mockImplementation(async ({ argv, host: target }) => {
      if (argv[0] === "/bin/codex") {
        data.set(target.id, data.get(target.id)!.map((item) =>
          item.agent === "codex" ? { ...item, installedVersion: "2", installId: item.installId + ":new" } : item));
      }
      if (argv[0] === "/bin/kimi") return { ...exitZero, output: "staged" };
      if (target.id === "remote" && argv[0] === "/bin/claude") return disconnected;
      return exitZero;
    });
    const results = await service.runAll();
    expect(results.map((item) => [item.hostId, item.agentId, item.outcome])).toEqual([
      ["local", "codex", "applied"], ["local", "kimi", "pending-restart"], ["local", "claude", "still-outdated"],
      ["remote", "codex", "applied"], ["remote", "claude", "unknown"],
    ]);
    expect(state(service).runs.kimi?.phase).toBe("pending-restart");
    expect(state(service).runs.claude).toMatchObject({ phase: "failed", diagnostic: { category: "still-outdated" } });
    expect(state(service, "remote").runs.claude).toMatchObject({ phase: "unknown", diagnostic: { category: "disconnected" } });
    expect(probe.invalidateVersionCache).toHaveBeenCalledWith("remote", "/bin/claude");
    expect(onLocalCliUpdated.mock.calls).toEqual([["codex"]]);
    expect(JSON.stringify(service.getState())).not.toContain("API_TOKEN");
  });

  it("revalidates unknown items before retrying and automatically on reconnect despite cooldown", async () => {
    vi.useFakeTimers();
    const { service, runner, hosts, data, probe } = fixture({ remote: [cli("codex")] });
    service.observeHosts([observed(hosts[0], "online")]);
    await vi.advanceTimersByTimeAsync(10_000);
    runner.mockResolvedValue(disconnected);
    await service.runUpdate({ hostId: "remote", agentId: "codex" });
    probe.probeHost.mockRejectedValueOnce(new Error("offline"));
    await expect(service.runUpdate({ hostId: "remote", agentId: "codex" })).resolves.toMatchObject({ outcome: "unknown" });
    expect(runner).toHaveBeenCalledTimes(1);
    data.set("remote", [cli("codex", { installedVersion: "2" })]);
    service.observeHosts([observed(hosts[0], "offline")]);
    service.observeHosts([observed(hosts[0], "online")]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state(service, "remote")).toMatchObject({ updates: [], runs: {} });
    expect(probe.probeHost.mock.lastCall?.[2]?.recheckVersions?.has("codex")).toBe(true);
  });

  it("discards a finished run from an old generation and unsubscribes listeners", async () => {
    const { service, runner, onLocalCliUpdated } = fixture();
    await service.check({ hostId: "local" });
    const pause = deferred<AgentCliUpdaterResult>();
    runner.mockImplementation(() => pause.promise);
    const seen: AgentCliUpdateSnapshot[] = [];
    const unsubscribe = service.onChange((snapshot) => seen.push(snapshot));
    const running = service.runUpdate({ hostId: "local", agentId: "codex" });
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
    service.onHostChanged("local");
    expect(runner.mock.calls[0][0].signal?.aborted).toBe(true);
    expect(service.activeUpdateCount()).toBe(1);
    expect(state(service)).toMatchObject({ updates: [], runs: {} });
    unsubscribe();
    const count = seen.length;
    pause.resolve(exitZero);
    await expect(running).resolves.toMatchObject({ diagnostic: { category: "install-changed" } });
    expect(seen).toHaveLength(count);
    expect(onLocalCliUpdated).not.toHaveBeenCalled();
    expect(service.activeUpdateCount()).toBe(0);
  });

  it("filters manual and already running items when running updates for one host", async () => {
    const { service, registryEntry, runner } = fixture({
      local: [cli("codex"), cli("gemini"), cli("claude")], remote: [cli("claude")],
    });
    registryEntry.mockImplementationOnce(() => ({
      agent: "codex", command: "codex", latestSource: () => ({ kind: "npm", package: "codex" }),
      planUpdate: () => ({ runnable: false, channel: "homebrew", command: "brew upgrade codex" }),
    }));
    await Promise.all([service.check({ hostId: "local" }), service.check({ hostId: "remote" })]);
    const pause = deferred<AgentCliUpdaterResult>();
    runner.mockImplementationOnce(() => pause.promise);
    const existing = service.runUpdate({ hostId: "local", agentId: "claude" });
    await vi.waitFor(() => expect(runner).toHaveBeenCalledOnce());
    const batch = await service.runAll({ hostId: "local" });
    expect(batch.map(({ hostId, agentId }) => [hostId, agentId])).toEqual([["local", "gemini"]]);
    pause.resolve(exitZero);
    await existing;
  });

  it("executes the verified programPath plus subcommand args using the production registry across single, runAll, and SSH paths", async () => {
    const hosts = [host("local", "127.0.0.1"), host("remote", "10.0.0.8")];
    const data = new Map<string, DiscoveredAgentCli[]>([
      ["local", [
        cli("opencode", {
          command: "opencode", programPath: "/opt/homebrew/bin/opencode",
          realPath: "/opt/homebrew/Cellar/opencode/2.0.1/bin/opencode",
          canonicalTarget: "/opt/homebrew/Cellar/opencode", installedVersion: "2.0.1",
        }),
        cli("codex", {
          command: "codex", programPath: "/opt/homebrew/bin/codex",
          realPath: "/opt/homebrew/Caskroom/codex/0.130.0/codex",
          canonicalTarget: "/opt/homebrew/Caskroom/codex", installedVersion: "0.130.0",
        }),
      ]],
      ["remote", [
        cli("kimi", {
          command: "kimi", programPath: "/home/dev/.local/bin/kimi",
          realPath: "/home/dev/.local/bin/kimi",
          canonicalTarget: "/home/dev/.local/bin/kimi", installedVersion: "2.0.0",
        }),
      ]],
    ]);
    const probeHost = vi.fn<AgentCliProbeProvider["probeHost"]>(async (target, connectionKey, options) => ({
      hostId: target.id, connectionKey, probedAt: "",
      searchPath: target.id === "remote" ? "/home/dev/.nvm/versions/node/v22/bin:/usr/bin" : "/opt/homebrew/bin:/usr/bin",
      discovered: (data.get(target.id) ?? []).filter((item) => !options?.agents || options.agents.includes(item.agent)).map((item) => ({ ...item })),
    }));
    const runner = vi.fn(async (options: Omit<AgentCliUpdaterOptions, "remoteSpawner">): Promise<AgentCliUpdaterResult> => {
      const list = data.get(options.host.id) ?? [];
      for (const item of list) {
        if (item.programPath === options.argv[0]) item.installedVersion = "9.9.9";
      }
      return exitZero;
    });
    const service = new AgentCliUpdateService({
      hosts: () => hosts,
      isLocal: (target) => target.id === "local",
      hostConnectionKey: (target) => `${target.id}:${target.address}`,
      probe: { probeHost, invalidateVersionCache: vi.fn(), forgetHost: vi.fn() },
      latestRelease: { getLatest: vi.fn(async () => ({ version: "9.9.9", stale: false })) },
      registryEntry: agentCliUpdateEntry,
      runner,
      compareVersion: compareSemver,
    });
    liveServices.push(service);

    await Promise.all([service.check({ hostId: "local" }), service.check({ hostId: "remote" })]);
    const single = await service.runUpdate({ hostId: "local", agentId: "opencode" });
    expect(single).toEqual({ ok: true, outcome: "applied" });
    expect(runner.mock.calls[0][0].argv).toEqual(["/opt/homebrew/bin/opencode", "upgrade"]);

    const batch = await service.runAll();
    expect(batch).toEqual(expect.arrayContaining([
      { hostId: "local", agentId: "codex", ok: true, outcome: "applied" },
      { hostId: "remote", agentId: "kimi", ok: true, outcome: "applied" },
    ]));
    expect(runner.mock.calls.map(([call]) => call.argv)).toEqual([
      ["/opt/homebrew/bin/opencode", "upgrade"],
      ["/opt/homebrew/bin/codex", "update"],
      ["/home/dev/.local/bin/kimi", "update", "--yes"],
    ]);
    const remoteCall = runner.mock.calls.find(([call]) => call.host.id === "remote")![0];
    expect(remoteCall.extraPath).toBe("/home/dev/.nvm/versions/node/v22/bin:/usr/bin");
    expect(remoteCall.lockKey).toBe("/home/dev/.local/bin/kimi");
  });

  it("serializes updates across duplicate host records targeting the same local machine or SSH destination", async () => {
    const hosts = [host("local-a", "localhost"), host("local-b", "127.0.0.1")];
    const shared = cli("codex", { programPath: "/opt/homebrew/bin/codex", canonicalTarget: "/opt/homebrew/Caskroom/codex" });
    const data = new Map<string, DiscoveredAgentCli[]>([
      ["local-a", [{ ...shared }]],
      ["local-b", [{ ...shared }]],
    ]);
    let concurrent = 0;
    let peak = 0;
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const runner = vi.fn(async (): Promise<AgentCliUpdaterResult> => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      if (runner.mock.calls.length === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
        for (const items of data.values()) items[0].installedVersion = "2";
      }
      concurrent -= 1;
      return exitZero;
    });
    const service = new AgentCliUpdateService({
      hosts: () => hosts,
      isLocal: () => true,
      hostConnectionKey: (target) => JSON.stringify([target.id, target.address]),
      probe: {
        probeHost: vi.fn(async (target, connectionKey) => ({
          hostId: target.id, connectionKey, probedAt: "",
          discovered: (data.get(target.id) ?? []).map((item) => ({ ...item })),
        })),
        invalidateVersionCache: vi.fn(),
        forgetHost: vi.fn(),
      },
      latestRelease: { getLatest: vi.fn(async () => ({ version: "2", stale: false })) },
      registryEntry: () => ({
        agent: "codex", command: "codex", latestSource: () => ({ kind: "npm", package: "codex" }),
        planUpdate: () => ({ runnable: true, channel: "homebrew", args: ["update"], displayCommand: "codex update" }),
      }),
      runner,
      compareVersion: (left, right) => Number(left) - Number(right),
    });
    liveServices.push(service);

    await Promise.all([service.check({ hostId: "local-a" }), service.check({ hostId: "local-b" })]);
    const all = service.runAll();
    await firstStarted.promise;
    await Promise.resolve();
    expect(peak).toBe(1);
    releaseFirst.resolve();
    const results = await all;
    expect(peak).toBe(1);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      { hostId: "local-a", agentId: "codex", ok: true, outcome: "applied" },
      { hostId: "local-b", agentId: "codex", ok: true, outcome: "applied" },
    ]);
  });

  it("aborts in-flight updates and notifies subscribers when a host disappears or changes credentials in observeHosts", async () => {
    const { service, hosts, runner } = fixture();
    const snapshots: AgentCliUpdateSnapshot[] = [];
    service.onChange((snapshot) => snapshots.push(snapshot));
    await service.check({ hostId: "remote" });

    let capturedSignal: AbortSignal | undefined;
    const hold = deferred<AgentCliUpdaterResult>();
    runner.mockImplementationOnce((options) => {
      capturedSignal = options.signal;
      return hold.promise;
    });

    const pending = service.runUpdate({ hostId: "remote", agentId: "codex" });
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);

    hosts.splice(1, 1);
    service.observeHosts([observed(hosts[0], "online")]);
    expect(capturedSignal?.aborted).toBe(true);
    expect(snapshots.at(-1)?.hosts.map((entry) => entry.hostId)).toEqual(["local"]);

    hold.resolve(exitZero);
    await expect(pending).resolves.toMatchObject({ ok: false, outcome: "still-outdated", diagnostic: { category: "install-changed" } });
  });

  it("stops accepting new updates and awaits in-flight runner cleanup during stop()", async () => {
    const { service, runner } = fixture();
    await service.check({ hostId: "local" });
    const cleanup = deferred<AgentCliUpdaterResult>();
    let aborted = false;
    runner.mockImplementationOnce((options) => {
      options.signal?.addEventListener("abort", () => { aborted = true; });
      return cleanup.promise;
    });

    const run = service.runUpdate({ hostId: "local", agentId: "codex" });
    await vi.waitFor(() => expect(runner).toHaveBeenCalledOnce());

    let stopResolved = false;
    const stopping = service.stop(5_000).then(() => { stopResolved = true; });
    expect(aborted).toBe(true);
    expect(await service.runUpdate({ hostId: "remote", agentId: "codex" })).toMatchObject({ ok: false });
    await Promise.resolve();
    expect(stopResolved).toBe(false);

    cleanup.resolve({ ok: false, exitCode: null, disconnected: false, output: "" });
    await stopping;
    await run;
    expect(stopResolved).toBe(true);
  });
});
