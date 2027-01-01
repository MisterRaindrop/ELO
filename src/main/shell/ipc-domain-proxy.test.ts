import { describe, expect, it, vi } from "vitest";
import { sessionSearchChannels } from "../../shared/session-search";
import { agentHubChannels } from "../../shared/settings/agent-hub-channels";
import { statsChannels } from "../../shared/settings/stats-channels";
import type { UsageStatsReport } from "../../shared/usage-stats";
import { worktreeCleanupChannels, type WorktreeCleanupHostScan } from "../../shared/worktree-cleanup";
import { registerStatsIpc } from "../ipc/register-stats-ipc";
import type { CoreRoutingDomainId, IpcMainLike } from "./core-bridge";
import { CoreRpcError } from "./core-launcher";
import {
  DUAL_TRACK_IPC_STATS_CHANNEL,
  installDualTrackIpcRouter,
  type CoreBridgeRoutingLike,
} from "./ipc-domain-proxy";
import { getIpcRoutesForDomain, IPC_DOMAIN_ROUTES, type IpcDomainRoute } from "./ipc-routing-table";

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown | Promise<unknown>;

function createFakeIpcMain() {
  const handlers = new Map<string, IpcHandler>();
  const ipcMain: IpcMainLike = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };
  return {
    ipcMain,
    handlers,
    async invoke(channel: string, event: unknown, ...args: unknown[]): Promise<unknown> {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`No IPC handler registered for ${channel}`);
      return await handler(event, ...args);
    },
  };
}

class PrototypeFakeIpcMain implements IpcMainLike {
  readonly handlers = new Map<string, IpcHandler>();

  handle(channel: string, listener: IpcHandler): void {
    this.handlers.set(channel, listener);
  }

  removeHandler(channel: string): void {
    this.handlers.delete(channel);
  }
}

function createFakeCoreBridge(initialRustDomains: CoreRoutingDomainId[] = []) {
  const rustDomains = new Set<string>(initialRustDomains);
  const callCore = vi.fn(async (method: string, params?: unknown): Promise<unknown> => ({
    engine: "rust",
    method,
    params,
  }));

  const bridge: CoreBridgeRoutingLike & {
    setDomainRust(domain: CoreRoutingDomainId, enabled: boolean): void;
    callCoreMock: typeof callCore;
  } = {
    isDomainRust(domain: CoreRoutingDomainId | string): boolean {
      return rustDomains.has(domain);
    },
    callCore: callCore as CoreBridgeRoutingLike["callCore"],
    callCoreMock: callCore,
    setDomainRust(domain: CoreRoutingDomainId, enabled: boolean): void {
      if (enabled) rustDomains.add(domain);
      else rustDomains.delete(domain);
    },
  };

  return bridge;
}

describe("installDualTrackIpcRouter", () => {
  const trustedEvent = { sender: { id: 1 }, trusted: true };
  const untrustedEvent = { sender: { id: 99 }, trusted: false };
  const isTrustedSender = (event: unknown): boolean =>
    Boolean(event && typeof event === "object" && (event as { trusted?: boolean }).trusted === true);

  it("routes to Legacy Node when domain is disabled and dynamically switches to Rust and back live", async () => {
    const fake = createFakeIpcMain();
    const bridge = createFakeCoreBridge([]);
    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, { isTrustedSender });

    expect(router.routesCount).toBe(IPC_DOMAIN_ROUTES.length);

    const legacyStatus = vi.fn(async () => ({ engine: "legacy-node" }));
    fake.ipcMain.handle("agent-hub:instructions-get", legacyStatus);

    // 1. Disabled -> Legacy Node
    const first = await fake.invoke("agent-hub:instructions-get", trustedEvent);
    expect(first).toEqual({ engine: "legacy-node" });
    expect(legacyStatus).toHaveBeenCalledTimes(1);
    expect(bridge.callCoreMock).not.toHaveBeenCalled();

    // 2. Enable Rust switch live -> routes to elo-core
    bridge.setDomainRust("agent-hub", true);
    const second = await fake.invoke("agent-hub:instructions-get", trustedEvent, { refresh: true });
    expect(second).toEqual({
      engine: "rust",
      method: "agent-hub:instructions-get",
      params: { refresh: true },
    });
    expect(bridge.callCoreMock).toHaveBeenCalledTimes(1);
    expect(legacyStatus).toHaveBeenCalledTimes(1);

    // 3. Disable Rust switch live -> seamlessly back to Legacy Node
    bridge.setDomainRust("agent-hub", false);
    const third = await fake.invoke("agent-hub:instructions-get", trustedEvent);
    expect(third).toEqual({ engine: "legacy-node" });
    expect(legacyStatus).toHaveBeenCalledTimes(2);
    expect(bridge.callCoreMock).toHaveBeenCalledTimes(1);

    const stats = router.getStats();
    expect(stats["agent-hub"]).toEqual({
      rustCalls: 1,
      legacyCalls: 2,
      fallbacks: 0,
      errors: 0,
    });

    router.dispose();
  });

  it("keeps the live Agent Hub snapshot and secret payloads in Electron even with Rust enabled", async () => {
    const fake = createFakeIpcMain();
    const bridge = createFakeCoreBridge(["agent-hub"]);
    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, { isTrustedSender });
    for (const channel of Object.values(agentHubChannels)) {
      if (channel === agentHubChannels.instructionsGet || channel === agentHubChannels.instructionPreview) continue;
      const handler = vi.fn(async () => ({ ok: true }));
      fake.ipcMain.handle(channel, handler);
      await expect(fake.invoke(channel, untrustedEvent, {})).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(fake.invoke(channel, trustedEvent, {})).resolves.toEqual({ ok: true });
      expect(handler).toHaveBeenCalledOnce();
    }
    expect(bridge.callCoreMock).not.toHaveBeenCalled();
    router.dispose();
  });

  it("enforces isTrustedSender BEFORE invoking elo-core and on elo-core:routing-stats", async () => {
    const fake = createFakeIpcMain();
    const bridge = createFakeCoreBridge(["agent-hub"]);
    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, { isTrustedSender });

    const legacyHandler = vi.fn(async () => ({ ok: true }));
    fake.ipcMain.handle("agent-hub:status", legacyHandler);

    await expect(fake.invoke("agent-hub:status", untrustedEvent)).rejects.toMatchObject({
      name: "CoreRpcError",
      code: "UNAUTHORIZED",
      message: "Untrusted IPC sender",
    });
    expect(bridge.callCoreMock).not.toHaveBeenCalled();
    expect(legacyHandler).not.toHaveBeenCalled();

    await expect(fake.invoke(DUAL_TRACK_IPC_STATS_CHANNEL, untrustedEvent)).rejects.toMatchObject({
      name: "CoreRpcError",
      code: "UNAUTHORIZED",
    });

    const statsViaIpc = (await fake.invoke(DUAL_TRACK_IPC_STATS_CHANNEL, trustedEvent)) as Record<
      CoreRoutingDomainId,
      { rustCalls: number; legacyCalls: number; fallbacks: number; errors: number }
    >;
    expect(statsViaIpc["agent-hub"].errors).toBe(1);
    expect(statsViaIpc["agent-hub"].rustCalls).toBe(0);

    router.dispose();
  });

  it("respects matchArgs predicate for conditional knowledge routing on plugin:panel-request", async () => {
    const fake = createFakeIpcMain();
    const bridge = createFakeCoreBridge(["knowledge"]);
    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, { isTrustedSender });

    const legacyPanelRequest = vi.fn(async (_event, pluginId: unknown, name: unknown) => ({
      engine: "legacy",
      pluginId,
      name,
    }));
    fake.ipcMain.handle("plugin:panel-request", legacyPanelRequest);

    // Matching plugin -> routed to Rust knowledge.panel.request
    const kbResult = await fake.invoke("plugin:panel-request", trustedEvent, "moshi.knowledge", "dashboard", {
      days: 7,
    });
    expect(kbResult).toEqual({
      engine: "rust",
      method: "knowledge.panel.request",
      params: { name: "dashboard", input: { days: 7 } },
    });

    // Non-matching plugin -> stays on Legacy Node even though knowledge domain is Rust!
    const otherResult = await fake.invoke("plugin:panel-request", trustedEvent, "moshi.other-plugin", "dashboard", {});
    expect(otherResult).toEqual({
      engine: "legacy",
      pluginId: "moshi.other-plugin",
      name: "dashboard",
    });
    expect(legacyPanelRequest).toHaveBeenCalledTimes(1);
    expect(bridge.callCoreMock).toHaveBeenCalledTimes(1);
    expect(router.getStats().knowledge).toEqual({
      rustCalls: 1,
      legacyCalls: 0,
      fallbacks: 0,
      errors: 0,
    });

    router.dispose();
  });

  it("falls back gracefully to legacyHandler on CoreRpcError UNAVAILABLE and logs structured warning", async () => {
    const fake = createFakeIpcMain();
    const bridge = createFakeCoreBridge(["worktrees"]);
    bridge.callCoreMock.mockRejectedValueOnce(new CoreRpcError("UNAVAILABLE", "elo-core binary not found"));
    const logger = { warn: vi.fn() };
    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, { isTrustedSender, logger });

    const legacyOverview = vi.fn(async () => ({ hostId: "local", repos: [], checkedAt: 1, directories: {} }));
    fake.ipcMain.handle("worktrees:overview", legacyOverview);

    const result = await fake.invoke("worktrees:overview", trustedEvent, {
      hostId: "local",
      directories: ["/tmp/repo"],
      shown: ["/tmp/repo-wt"],
    });
    expect(result).toEqual({ hostId: "local", repos: [], checkedAt: 1, directories: {} });
    expect(bridge.callCoreMock).toHaveBeenCalledWith("worktrees.overview", {
      hostId: "local",
      directories: ["/tmp/repo"],
      shownWorktrees: ["/tmp/repo-wt"],
    });
    expect(legacyOverview).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[1]).toMatchObject({
      channel: "worktrees:overview",
      domain: "worktrees",
      method: "worktrees.overview",
    });
    expect(router.getStats().worktrees).toEqual({
      rustCalls: 0,
      legacyCalls: 0,
      fallbacks: 1,
      errors: 0,
    });

    router.dispose();
  });

  it("does NOT fall back when fallbackOnUnavailable is false", async () => {
    const fake = createFakeIpcMain();
    const bridge = createFakeCoreBridge(["core-db"]);
    bridge.callCoreMock.mockRejectedValueOnce(new CoreRpcError("UNAVAILABLE", "core restarting"));
    const customRoutes: readonly IpcDomainRoute[] = [
      {
        channel: "elo-core-db:health",
        domain: "core-db",
        method: "core-db.health",
        fallbackOnUnavailable: false,
      },
    ];
    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, {
      isTrustedSender,
      routes: customRoutes,
    });

    const legacyHealth = vi.fn(async () => ({ ok: true }));
    fake.ipcMain.handle("elo-core-db:health", legacyHealth);

    await expect(fake.invoke("elo-core-db:health", trustedEvent)).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(legacyHealth).not.toHaveBeenCalled();
    expect(router.getStats()["core-db"]).toEqual({
      rustCalls: 0,
      legacyCalls: 0,
      fallbacks: 0,
      errors: 1,
    });

    router.dispose();
  });

  it("propagates real domain errors directly from Rust without falling back to Legacy Node", async () => {
    const fake = createFakeIpcMain();
    const bridge = createFakeCoreBridge(["worktrees"]);
    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, { isTrustedSender });

    const legacyReuse = vi.fn(async () => ({ ok: true }));
    fake.ipcMain.handle("worktrees:reuse", legacyReuse);

    for (const code of ["INVALID_ARGUMENT", "NOT_FOUND", "FORBIDDEN", "CONFLICT"] as const) {
      bridge.callCoreMock.mockRejectedValueOnce(new CoreRpcError(code, `Domain error ${code}`));
      await expect(fake.invoke("worktrees:reuse", trustedEvent, { path: "/repo-wt" })).rejects.toMatchObject({
        code,
        message: `Domain error ${code}`,
      });
    }

    expect(legacyReuse).not.toHaveBeenCalled();
    expect(router.getStats().worktrees).toEqual({
      rustCalls: 0,
      legacyCalls: 0,
      fallbacks: 0,
      errors: 4,
    });

    router.dispose();
  });

  it("keeps Bot IPC on Node without attempting Rust when all three domain switches are enabled", async () => {
    const fake = createFakeIpcMain();
    const domains = ["bots", "mobile", "voice-control"] as const;
    const bridge = createFakeCoreBridge([...domains]);
    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, { isTrustedSender });
    const independentMethods = new Set([
      "mobile.health", "voice.runtime.status", "voice.character.get", "voice.speaker.status", "voice.speaker.control",
    ]);

    for (const domain of domains) {
      const routes = getIpcRoutesForDomain(domain).filter(({ method }) =>
        !method.startsWith("devices.") && !independentMethods.has(method));
      expect(routes.length, domain).toBeGreaterThan(0);
      for (const { channel } of routes) {
        const input = { id: "example" };
        const handler = vi.fn(() => channel);
        fake.ipcMain.handle(channel, handler);
        await expect(fake.invoke(channel, trustedEvent, input)).resolves.toBe(channel);
        expect(handler).toHaveBeenCalledExactlyOnceWith(trustedEvent, input);
      }
      expect(router.getStats()[domain]).toEqual({
        legacyCalls: routes.length, rustCalls: 0, fallbacks: 0, errors: 0,
      });
    }
    expect(bridge.callCoreMock).not.toHaveBeenCalled();

    // Independent probes still follow the very same rollout switches.
    for (const { channel, method } of IPC_DOMAIN_ROUTES.filter((route) => independentMethods.has(route.method))) {
      fake.ipcMain.handle(channel, () => "legacy");
      await expect(fake.invoke(channel, trustedEvent)).resolves.toMatchObject({ engine: "rust", method });
    }
    router.dispose();
  });

  it("keeps worktree cleanup on Node when Rust worktrees are enabled", async () => {
    const fake = createFakeIpcMain();
    const bridge = createFakeCoreBridge(["worktrees"]);
    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, { isTrustedSender });
    const scan = {
      hostId: "host-1",
      hostName: "Build Mac",
      scannedAt: 100,
      state: "ok",
      repoErrors: [],
      candidates: [],
    } satisfies WorktreeCleanupHostScan;
    const legacyScan = vi.fn(() => scan);
    fake.ipcMain.handle(worktreeCleanupChannels.scan, legacyScan);
    const input = { hostId: scan.hostId, directories: ["/repo"], sessionCwds: { "term-1": "/repo/wt" } };

    await expect(fake.invoke(worktreeCleanupChannels.scan, trustedEvent, input)).resolves.toEqual(scan);
    expect(legacyScan).toHaveBeenCalledExactlyOnceWith(trustedEvent, input);

    // A row is known by the id and token of the scan that found it, so the same engine has to answer.
    for (const channel of [worktreeCleanupChannels.inspect, worktreeCleanupChannels.remove]) {
      const legacy = vi.fn(() => channel);
      fake.ipcMain.handle(channel, legacy);
      const row = { hostId: scan.hostId, repo: "/repo", path: "/repo/wt", token: "seen" };
      await expect(fake.invoke(channel, trustedEvent, row)).resolves.toBe(channel);
      expect(legacy).toHaveBeenCalledExactlyOnceWith(trustedEvent, row);
    }
    expect(bridge.callCoreMock).not.toHaveBeenCalled();
    expect(router.getStats().worktrees.legacyCalls).toBe(3);
    router.dispose();
  });

  it("preserves the desktop usage report shape and forced refresh when Rust usage is enabled", async () => {
    const fake = createFakeIpcMain();
    const bridge = createFakeCoreBridge(["usage-stats"]);
    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, { isTrustedSender });
    const report = {
      range: "7d",
      trackedSince: 100,
      sessionsStarted: 2,
      workingMs: 300,
      prsCreated: 1,
      providers: { claude: { enabled: true }, codex: { enabled: false }, google: { enabled: true } },
      scanning: false,
      lastScanAt: 200,
      sources: [{ key: "local", label: "", local: true, lastScanAt: 200, partial: false, files: 0 }],
      daily: [],
      sessions: [],
      sessionCounts: [],
      models: [],
      projects: [],
      providerWindows: [],
    } satisfies UsageStatsReport;
    const scanReport = { ...report, scanning: true };
    const usageStats = {
      report: vi.fn(async () => report),
      scan: vi.fn(async () => scanReport),
      setProvider: vi.fn(async () => report),
    };
    registerStatsIpc(
      (channel, handler) => fake.ipcMain.handle(channel, (event, value) =>
        handler(event as Electron.IpcMainInvokeEvent, value)),
      { usageStats },
    );

    await expect(fake.invoke(statsChannels.statsGet, trustedEvent, { range: "7d" })).resolves.toEqual(report);
    await expect(fake.invoke(statsChannels.statsScan, trustedEvent, { range: "7d", force: true })).resolves.toEqual(scanReport);
    await expect(fake.invoke(statsChannels.statsScan, trustedEvent, { range: "7d" })).resolves.toEqual(scanReport);
    expect(usageStats.report).toHaveBeenCalledExactlyOnceWith({ range: "7d" });
    expect(usageStats.scan.mock.calls).toEqual([[{ range: "7d", force: true }], [{ range: "7d", force: false }]]);
    expect(bridge.callCoreMock).not.toHaveBeenCalled();
    expect(router.getStats()["usage-stats"].legacyCalls).toBe(3);
    router.dispose();
  });

  it.each([false, true])("validates desktop search before dispatch (Rust enabled: %s)", async (rustEnabled) => {
    const fake = createFakeIpcMain();
    const bridge = createFakeCoreBridge(rustEnabled ? ["search"] : []);
    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, { isTrustedSender });
    const legacyQuery = vi.fn(async () => ({ hits: [] }));
    fake.ipcMain.handle(sessionSearchChannels.query, legacyQuery);

    await expect(fake.invoke(sessionSearchChannels.query, trustedEvent)).rejects.toThrow("无效的电脑");
    await expect(fake.invoke(sessionSearchChannels.query, trustedEvent, { query: "" })).rejects.toThrow("无效的电脑");
    await expect(fake.invoke(sessionSearchChannels.query, trustedEvent, { source: "host:bad id", query: "" })).rejects.toThrow("无效的电脑");
    await expect(fake.invoke(sessionSearchChannels.query, trustedEvent, { source: "local", query: 42 })).rejects.toThrow("无效的搜索内容");
    await expect(fake.invoke(sessionSearchChannels.query, trustedEvent, { source: "local" })).rejects.toThrow("无效的搜索内容");
    expect(bridge.callCoreMock).not.toHaveBeenCalled();
    expect(legacyQuery).not.toHaveBeenCalled();

    const input = { source: "host:prod-1", query: "" };
    await fake.invoke(sessionSearchChannels.query, trustedEvent, input);
    if (rustEnabled) {
      expect(bridge.callCoreMock).toHaveBeenCalledExactlyOnceWith("search.query", { hostIds: ["prod-1"], query: "" });
      expect(legacyQuery).not.toHaveBeenCalled();
    } else {
      expect(legacyQuery).toHaveBeenCalledExactlyOnceWith(trustedEvent, input);
      expect(bridge.callCoreMock).not.toHaveBeenCalled();
    }
    router.dispose();
  });

  it("measures one end-to-end invocation across direct, legacy and Rust routes", async () => {
    const fake = createFakeIpcMain();
    const bridge = createFakeCoreBridge();
    const measure = vi.fn((_channel: string, run: () => unknown) => run());
    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, { isTrustedSender, measure });
    const channel = "agent-hub:instructions-get";
    fake.ipcMain.handle("skin:get", () => "skin");
    fake.ipcMain.handle(channel, async () => "legacy");
    expect(await fake.invoke("skin:get", trustedEvent)).toBe("skin");
    expect(await fake.invoke(channel, trustedEvent)).toBe("legacy");
    bridge.setDomainRust("agent-hub", true);
    expect(await fake.invoke(channel, trustedEvent)).toMatchObject({ engine: "rust" });
    expect(measure.mock.calls.map(([name]) => name)).toEqual(["skin:get", channel, channel]);
    router.dispose();
  });

  it("leaves unrouted channels completely unwrapped and restores ipcMain.handle cleanly on dispose", async () => {
    const fake = createFakeIpcMain();
    const originalHandle = fake.ipcMain.handle;
    const bridge = createFakeCoreBridge(["agent-hub"]);
    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, { isTrustedSender });

    expect(fake.ipcMain.handle).not.toBe(originalHandle);
    expect(fake.handlers.has(DUAL_TRACK_IPC_STATS_CHANNEL)).toBe(true);

    const unroutedHandler = vi.fn(() => "skin-ok");
    fake.ipcMain.handle("skin:get", unroutedHandler);
    // Exact original function reference registered with zero wrapper overhead
    expect(fake.handlers.get("skin:get")).toBe(unroutedHandler);

    router.dispose();
    // Idempotent second dispose
    router.dispose();

    expect(fake.ipcMain.handle).toBe(originalHandle);
    expect(fake.handlers.has(DUAL_TRACK_IPC_STATS_CHANNEL)).toBe(false);

    // Also verify prototype-inherited ipcMain (matching Electron's IpcMain class instance)
    const protoIpc = new PrototypeFakeIpcMain();
    const protoRouter = installDualTrackIpcRouter(protoIpc, bridge, { isTrustedSender });
    expect(Object.prototype.hasOwnProperty.call(protoIpc, "handle")).toBe(true);
    protoRouter.dispose();
    expect(Object.prototype.hasOwnProperty.call(protoIpc, "handle")).toBe(false);
    expect(protoIpc.handle).toBe(PrototypeFakeIpcMain.prototype.handle);
  });

  it("keeps live pairing status on Node and returns defensively cloned Rust stats", async () => {
    const fake = createFakeIpcMain();
    const bridge = createFakeCoreBridge(["mobile"]);
    bridge.callCoreMock.mockResolvedValueOnce({ protocol: 1 });

    const router = installDualTrackIpcRouter(fake.ipcMain, bridge, { isTrustedSender });
    const status = { available: true, enabled: false, running: false, devices: [{ id: "paired-device" }] };
    fake.ipcMain.handle("mobile-settings:status", async () => status);
    fake.ipcMain.handle("mobile:health", async () => ({ protocol: 0 }));

    await expect(fake.invoke("mobile-settings:status", trustedEvent)).resolves.toEqual(status);
    expect(bridge.callCoreMock).not.toHaveBeenCalled();
    await expect(fake.invoke("mobile:health", trustedEvent)).resolves.toEqual({ protocol: 1 });

    const statsSnapshot = router.getStats();
    statsSnapshot.mobile.rustCalls = 999;
    expect(router.getStats().mobile.rustCalls).toBe(1);

    router.dispose();
  });
});
