import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { hostForSource, resumeCommand } from "../../renderer/src/search/session-search-model";
import { checkpointChannels } from "../../shared/checkpoints";
import type { HostSnapshot } from "../../shared/contracts";
import { mobileSettingsChannels } from "../../shared/mobile-settings";
import { pluginChannels } from "../../shared/plugins/plugin-ipc";
import { prReviewChannels } from "../../shared/pr-review";
import { sessionSearchChannels, type SessionSearchResult } from "../../shared/session-search";
import { agentHubChannels } from "../../shared/settings/agent-hub-channels";
import { voiceChannels } from "../../shared/voice";
import { voiceActionChannels, voiceFeatureChannels, voiceGeminiChannels } from "../../shared/voice-settings";
import { worktreeCleanupChannels } from "../../shared/worktree-cleanup";
import { CORE_ROUTING_DOMAINS, isCoreRoutingDomainId, type IpcMainLike } from "./core-bridge";
import { CoreRpcError } from "./core-launcher";
import { installDualTrackIpcRouter, type CoreBridgeRoutingLike } from "./ipc-domain-proxy";
import {
  getIpcRouteCountByDomain,
  getIpcRouteForChannel,
  getIpcRoutesForDomain,
  IPC_DOMAIN_ROUTES,
} from "./ipc-routing-table";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

function extractQuotedStrings(source: string): string[] {
  const results: string[] = [];
  for (const match of source.matchAll(/"([^"]+)"/gu)) {
    results.push(match[1]);
  }
  return results;
}

function extractConstSlice(source: string, constName: string): string[] {
  const pattern = new RegExp(`const\\s+${constName}[^=]*=\\s*&?\\[([\\s\\S]*?)\\];`, "u");
  const match = source.match(pattern);
  if (!match) {
    throw new Error(`Could not locate const ${constName}`);
  }
  return extractQuotedStrings(match[1]);
}

function collectMountedRustRpcMethods(): Set<string> {
  const mounted = new Set<string>();

  const routesRs = readFileSync(resolve(REPO_ROOT, "crates/elo-core/src/wiring/routes.rs"), "utf8");
  const coreDbRs = readFileSync(resolve(REPO_ROOT, "crates/elo-core/src/core_db_module.rs"), "utf8");
  const agentHubRs = readFileSync(resolve(REPO_ROOT, "crates/elo-agent-hub/src/module.rs"), "utf8");
  const autopilotRs = readFileSync(resolve(REPO_ROOT, "crates/elo-autopilot/src/module.rs"), "utf8");
  const mobileFirewallRs = readFileSync(resolve(REPO_ROOT, "crates/elo-mobile/src/firewall.rs"), "utf8");

  // 1. Static route slices in routes.rs
  for (const constName of [
    "WORKTREES",
    "DEVICES",
    "KNOWLEDGE_FLYWHEEL",
    "CLI_UPDATE",
    "SEARCH",
    "USAGE",
    "TERMINAL",
    "BOTS",
    "CONNECTORS",
    "AGENTS",
    "VOICE",
  ]) {
    for (const method of extractConstSlice(routesRs, constName)) {
      mounted.add(method);
    }
  }

  // 2. Knowledge routes in routes.rs (`knowledge.<m>` and `knowledge/<m>`)
  for (const method of extractConstSlice(routesRs, "METHODS")) {
    mounted.add(`knowledge.${method}`);
    mounted.add(`knowledge/${method}`);
  }

  // 3. Core DB routes in core_db_module.rs
  for (const method of extractConstSlice(coreDbRs, "RPC_METHODS")) {
    mounted.add(method);
  }

  // 4. Agent Hub routes in crates/elo-agent-hub/src/module.rs
  for (const method of extractConstSlice(agentHubRs, "RPC_METHODS")) {
    mounted.add(method);
  }
  const remoteProvisionMatch = agentHubRs.match(/const\s+REMOTE_PROVISION_APPLY\s*:\s*&str\s*=\s*"([^"]+)"/u);
  if (remoteProvisionMatch) {
    mounted.add(remoteProvisionMatch[1]);
  }

  // 5. Autopilot routes (module RPC_METHODS + routes.rs chain + dot aliases)
  const autopilotExtra = [
    "autopilot:run-status",
    "autopilot:run-get",
    "autopilot:browser",
    "autopilot:browser-action",
    "autopilot:browser-screenshot",
  ];
  for (const method of [...extractConstSlice(autopilotRs, "RPC_METHODS"), ...autopilotExtra]) {
    const suffix = method.replace(/^autopilot:/u, "");
    mounted.add(method);
    mounted.add(`autopilot.${suffix}`);
    if (suffix.includes("-")) {
      mounted.add(`autopilot.${suffix.replaceAll("-", ".")}`);
    }
  }

  // 6. Mobile routes (`mobile.health`, `mobile.snapshot`, `mobile.command` + firewall commands)
  for (const base of ["mobile.health", "mobile.snapshot", "mobile.command"]) {
    mounted.add(base);
  }
  const desktopOnlyChannels = new Set(extractConstSlice(mobileFirewallRs, "DESKTOP_ONLY_CHANNELS"));
  const desktopOnlyPrefixes = extractConstSlice(mobileFirewallRs, "DESKTOP_ONLY_PREFIXES");
  const mobileMacroMatch = mobileFirewallRs.match(/mobile_commands!\s*\{([\s\S]*?)\n\}/u);
  if (mobileMacroMatch) {
    for (const cmd of mobileMacroMatch[1].matchAll(/"([^"]+)"\s*=>\s*(?:true|false)/gu)) {
      const name = cmd[1];
      if (desktopOnlyChannels.has(name) || desktopOnlyPrefixes.some((prefix) => name.startsWith(prefix))) {
        continue;
      }
      mounted.add(name);
      mounted.add(`mobile.${name}`);
    }
  }

  return mounted;
}

const mainOnlyAgentHubMethods = new Set<string>([
  agentHubChannels.remoteReconnect, agentHubChannels.mcpDiagnose, agentHubChannels.customMcpList,
  agentHubChannels.customMcpSave, agentHubChannels.customMcpDelete, agentHubChannels.customMcpSync,
  agentHubChannels.skillsScan, agentHubChannels.skillAdopt, agentHubChannels.skillManagedUpdateConfig,
  agentHubChannels.skillManagedPull, agentHubChannels.skillManagedCheckUpdates, agentHubChannels.skillManagedDelete,
  agentHubChannels.skillDistribute,
  agentHubChannels.skillMarketplacesList, agentHubChannels.skillMarketplaceSave, agentHubChannels.skillMarketplaceDelete,
]);

describe("ipc-routing-table", () => {
  it("keeps per-host detection on the snapshot service when the agents domain uses Rust", () => {
    expect(getIpcRouteForChannel("agent-catalog:detect")).toMatchObject({ domain: "agents", legacyOnly: true });
  });

  it("reads Mobile connection state and invokes bundled plugins through their owning services", () => {
    expect(getIpcRouteForChannel(mobileSettingsChannels.status)).toBeUndefined();
    expect(getIpcRouteForChannel(pluginChannels.invokeCommand)).toBeUndefined();
    expect(getIpcRouteForChannel(pluginChannels.panelCall)).toBeUndefined();
  });

  it("covers all 14 CoreRoutingDomainId domains with unique channels and valid domain IDs", () => {
    const counts = getIpcRouteCountByDomain();
    for (const domain of CORE_ROUTING_DOMAINS) {
      expect(counts[domain], `domain "${domain}" should have at least one route`).toBeGreaterThan(0);
    }

    const seenChannels = new Set<string>();
    for (const route of IPC_DOMAIN_ROUTES) {
      expect(isCoreRoutingDomainId(route.domain)).toBe(true);
      expect(route.channel.trim().length).toBeGreaterThan(0);
      expect(route.method.trim().length).toBeGreaterThan(0);
      expect(seenChannels.has(route.channel), `duplicate channel: ${route.channel}`).toBe(false);
      seenChannels.add(route.channel);
      expect(getIpcRouteForChannel(route.channel)).toBe(route);
    }
  });

  it("maps every core-bound route method to an actual Rust RPC route mounted in elo-core", () => {
    const mountedRustMethods = collectMountedRustRpcMethods();
    const unmounted: string[] = [];

    for (const route of IPC_DOMAIN_ROUTES) {
      if (route.legacyOnly && mainOnlyAgentHubMethods.has(route.method)) continue;
      if (!mountedRustMethods.has(route.method)) {
        unmounted.push(`${route.domain}: ${route.channel} -> ${route.method}`);
      }
    }

    expect(unmounted).toEqual([]);
  });

  it("maps every Agent Hub channel and pins live services to Electron", () => {
    const agentHubRoutes = getIpcRoutesForDomain("agent-hub");
    const expectedChannels = Object.values(agentHubChannels);
    expect(agentHubRoutes).toHaveLength(expectedChannels.length);
    for (const channel of expectedChannels.filter(channel =>
      channel !== agentHubChannels.instructionsGet && channel !== agentHubChannels.instructionPreview)) {
      expect(getIpcRouteForChannel(channel)?.legacyOnly).toBe(true);
    }
    expect(agentHubRoutes.map((route) => route.channel).sort()).toEqual([...expectedChannels].sort());
    for (const route of agentHubRoutes) {
      expect(route.method).toBe(route.channel);
    }
  });

  it("pins the Bot runtime and its mobile and voice entry points to Electron (RFC 0004)", () => {
    for (const route of getIpcRoutesForDomain("bots")) {
      expect(route.legacyOnly, route.channel).toBe(true);
    }
    for (const channel of [
      "mobile:snapshot", "mobile:command", "mobile:approvals", "mobile:approval-resolve",
      "mobile:inbox", "mobile:inbox-action",
    ]) {
      expect(getIpcRouteForChannel(channel), channel).toMatchObject({ domain: "mobile", legacyOnly: true });
    }
    for (const channel of [
      voiceFeatureChannels.get, voiceFeatureChannels.set, voiceFeatureChannels.migrateLegacyToggle,
      voiceChannels.localLiveKitToken, voiceChannels.list, voiceChannels.create, voiceChannels.chat,
      voiceChannels.cancel, voiceChannels.endLive,
      voiceActionChannels.listProposals, voiceActionChannels.approve, voiceActionChannels.decline,
      voiceGeminiChannels.start, voiceGeminiChannels.stop, voiceGeminiChannels.sendText,
    ]) {
      expect(getIpcRouteForChannel(channel), channel).toMatchObject({ domain: "voice-control", legacyOnly: true });
    }
  });

  it("maps checkpoint and PR review state RPCs one-to-one to their desktop channels", () => {
    const routesRs = readFileSync(resolve(REPO_ROOT, "crates/elo-core/src/wiring/routes.rs"), "utf8");
    const checkpointAndReview = /^(checkpoints|pr-review)\./u;
    const mounted = extractConstSlice(routesRs, "WORKTREES").filter((method) => checkpointAndReview.test(method));
    const routes = getIpcRoutesForDomain("worktrees").filter(({ method }) => checkpointAndReview.test(method));
    expect(routes.map(({ method }) => method).sort()).toEqual(mounted.sort());
    expect(routes.every(({ fallbackOnUnavailable }) => fallbackOnUnavailable === false)).toBe(true);
    expect(Object.fromEntries(routes.map(({ channel, method }) => [channel, method]))).toEqual({
      [checkpointChannels.create]: "checkpoints.create",
      [checkpointChannels.list]: "checkpoints.list",
      [checkpointChannels.diff]: "checkpoints.diff",
      [checkpointChannels.restore]: "checkpoints.restore",
      [prReviewChannels.attributionRepoGet]: "pr-review.attribution-repo",
      [prReviewChannels.attributionFileGet]: "pr-review.attribution-file",
      [prReviewChannels.attributionRecordHuman]: "pr-review.attribution-record-human",
      [prReviewChannels.attributionClearFile]: "pr-review.attribution-clear",
      [prReviewChannels.reviewGuideGet]: "pr-review.guide-get",
      [prReviewChannels.prWatchList]: "pr-review.watch-list",
      [prReviewChannels.prWatchUpsert]: "pr-review.watch-upsert",
      [prReviewChannels.prWatchRemove]: "pr-review.watch-remove",
    });
  });

  it("keeps worktree cleanup on Electron, and never replays a removal on another engine", () => {
    // Rust plans and removes by path and plan token; the dialog sends row ids and expects its own rows back.
    for (const channel of [worktreeCleanupChannels.scan, worktreeCleanupChannels.inspect, worktreeCleanupChannels.remove]) {
      expect(getIpcRouteForChannel(channel)?.legacyOnly, channel).toBe(true);
    }
    // Once Rust serves it, a lost answer may still mean the worktree is gone.
    expect(getIpcRouteForChannel(worktreeCleanupChannels.remove)?.fallbackOnUnavailable).toBe(false);
  });

  it("maps desktop devices and the knowledge flywheel one-to-one to Rust", () => {
    const source = readFileSync(resolve(REPO_ROOT, "crates/elo-core/src/wiring/routes.rs"), "utf8");
    const mounted = extractConstSlice(source, "DEVICES");
    const routes = getIpcRoutesForDomain("mobile").filter(({ method }) => method.startsWith("devices."));
    expect(routes.map(({ method }) => method).sort()).toEqual(mounted.sort());
    for (const route of routes) {
      expect(route.legacyOnly, route.channel).not.toBe(true);
      const suffix = route.method.slice("devices.".length);
      const channel = suffix.replace(/^agent-control-(get|set)$/u, "$1-agent-control");
      expect(route.channel).toBe(`device:${channel}`);
    }
    expect(getIpcRouteForChannel("knowledge:pr-distill")?.method).toBe("knowledge.pr-distill");
    expect(getIpcRouteForChannel("knowledge:recall")?.method).toBe("knowledge.recall");
  });

  it("maps all 66 autopilot RPC_METHODS 1-to-1", () => {
    const autopilotRs = readFileSync(resolve(REPO_ROOT, "crates/elo-autopilot/src/module.rs"), "utf8");
    const expectedMethods = extractConstSlice(autopilotRs, "RPC_METHODS");
    const autopilotRoutes = getIpcRoutesForDomain("autopilot");

    expect(autopilotRoutes).toHaveLength(expectedMethods.length);
    expect(autopilotRoutes.map((route) => route.method).sort()).toEqual([...expectedMethods].sort());
  });

  it("keeps Kanban task dispatch on the legacy handler until Rust has full option parity", () => {
    const route = getIpcRouteForChannel("autopilot:task-dispatch");
    expect(route).toMatchObject({
      channel: "autopilot:task-dispatch",
      domain: "autopilot",
      method: "autopilot:task-dispatch",
      legacyOnly: true,
    });
  });

  it("does not forward Kanban batches to Rust when the Autopilot domain switch is enabled", async () => {
    const handlers = new Map<string, Parameters<IpcMainLike["handle"]>[1]>();
    const ipc: IpcMainLike = { handle: (channel, listener) => handlers.set(channel, listener) };
    const callCore = vi.fn();
    const router = installDualTrackIpcRouter(ipc, {
      isDomainRust: () => true,
      callCore: callCore as CoreBridgeRoutingLike["callCore"],
    });
    const legacy = vi.fn(() => ({ runs: ["legacy"] }));
    ipc.handle("autopilot:task-dispatch", legacy);
    const handler = handlers.get("autopilot:task-dispatch")!;
    await expect(handler({}, { projectId: "project", taskIds: ["task-1", "task-2"], backend: "codex" }))
      .resolves.toEqual({ runs: ["legacy"] });
    expect(callCore).not.toHaveBeenCalled();
    expect(legacy).toHaveBeenCalledOnce();
    expect(router.getStats().autopilot).toMatchObject({ rustCalls: 0, legacyCalls: 1 });
    router.dispose();
  });

  it("matches knowledge plugin:panel-request ONLY for moshi.knowledge and elo.knowledge", () => {
    const route = getIpcRouteForChannel("plugin:panel-request");
    expect(route).toBeDefined();
    expect(route?.domain).toBe("knowledge");
    expect(route?.method).toBe("knowledge.panel.request");
    expect(route?.matchArgs).toBeTypeOf("function");

    // Positional form
    expect(route?.matchArgs?.(["moshi.knowledge", "dashboard", {}])).toBe(true);
    expect(route?.matchArgs?.(["elo.knowledge", "search", { q: "rust" }])).toBe(true);
    expect(route?.matchArgs?.(["moshi.other", "dashboard", {}])).toBe(false);
    expect(route?.matchArgs?.(["knowledge", "dashboard", {}])).toBe(false);

    // Object form
    expect(route?.matchArgs?.([{ pluginId: "moshi.knowledge", name: "overview" }])).toBe(true);
    expect(route?.matchArgs?.([{ pluginId: "elo.knowledge", name: "feed" }])).toBe(true);
    expect(route?.matchArgs?.([{ key: "moshi.knowledge", name: "feed" }])).toBe(true);
    expect(route?.matchArgs?.([{ pluginId: "third-party.plugin", name: "feed" }])).toBe(false);
    expect(route?.matchArgs?.([])).toBe(false);

    // Parameter building
    expect(route?.buildParams?.(["moshi.knowledge", "search", { query: "abc" }])).toEqual({
      name: "search",
      input: { query: "abc" },
    });
    expect(route?.buildParams?.([{ pluginId: "elo.knowledge", name: "dashboard", input: { days: 7 } }])).toEqual({
      name: "dashboard",
      input: { days: 7 },
    });
  });

  it("transforms Electron IPC payloads cleanly for Rust RPC parameter schemas", () => {
    // worktrees:overview maps `shown` -> `shownWorktrees`
    const overviewRoute = getIpcRouteForChannel("worktrees:overview");
    expect(
      overviewRoute?.buildParams?.([{ hostId: "local", directories: ["/repo"], shown: ["/repo-wt"] }]),
    ).toEqual({
      hostId: "local",
      directories: ["/repo"],
      shownWorktrees: ["/repo-wt"],
    });

    // usage-stats converts `range: "7d"` to `fromDay` / `throughDay`
    const statsRoute = getIpcRouteForChannel("stats:get");
    const statsParams = statsRoute?.buildParams?.([{ range: "7d" }]) as Record<string, unknown>;
    expect(statsParams.fromDay).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    expect(statsParams.throughDay).toMatch(/^\d{4}-\d{2}-\d{2}$/u);

    // bot:update flattens `{ id, draft }` -> `{ ...draft, id }`
    const botUpdate = getIpcRouteForChannel("bot:update");
    expect(botUpdate?.buildParams?.([{ id: "bot-1", draft: { name: "Nova" } }])).toEqual({
      id: "bot-1",
      name: "Nova",
    });

    // bot:delete wraps bare string id
    const botDelete = getIpcRouteForChannel("bot:delete");
    expect(botDelete?.buildParams?.(["bot-2"])).toEqual({ id: "bot-2" });

    // terminal:open ensures connectionId and viewNonce
    const termOpen = getIpcRouteForChannel("terminal:open");
    expect(termOpen?.buildParams?.([{ hostId: "local", sessionId: "s-1", columns: 120, rows: 40 }])).toEqual({
      hostId: "local",
      sessionId: "s-1",
      connectionId: "s-1",
      columns: 120,
      rows: 40,
      viewNonce: "default",
    });

  });
});

describe("session-search:query", () => {
  const route = getIpcRouteForChannel(sessionSearchChannels.query)!;
  const request = { source: "host:prod-1", query: "panic", agents: ["codex"], sort: "newest", limit: 2 };
  const hit = {
    source: "prod-1", agent: "codex", sessionId: "session-1", path: "/logs/1.jsonl", cwd: "/srv",
    title: "Investigate panic", messageCount: 4, role: "assistant", score: 0.25,
    createdAt: "2026-11-15T14:00:00Z", updatedAt: "2026-11-15T15:00:00Z", at: "2026-11-15T14:30:00Z",
    anchor: "3:1234567890abcdef", snippet: [{ text: "thread ", match: false }, { text: "panic", match: true }],
  };
  const host = { source: "prod-1", hits: [hit], error: null, truncated: false };

  it("round-trips a remote page through the proxy and restores the renderer's resume target and highlights", async () => {
    const handlers = new Map<string, Parameters<IpcMainLike["handle"]>[1]>();
    const ipc: IpcMainLike = { handle: (channel, listener) => handlers.set(channel, listener) };
    const hits = [hit, { ...hit, sessionId: "session-2", score: 10, updatedAt: hit.createdAt }];
    const callCore = vi.fn()
      .mockResolvedValueOnce({ hosts: [{ ...host, hits, truncated: true }], hits, truncated: true })
      .mockRejectedValueOnce(new CoreRpcError("UNAVAILABLE", "Core unavailable"));
    const router = installDualTrackIpcRouter(ipc, {
      isDomainRust: () => true,
      callCore: callCore as CoreBridgeRoutingLike["callCore"],
    }, { logger: { warn: vi.fn() } });
    const legacyResult = { source: request.source, outcome: "disabled", hits: [] };
    const legacy = vi.fn(() => legacyResult);
    ipc.handle(sessionSearchChannels.query, legacy);
    const query = handlers.get(sessionSearchChannels.query)!;
    const result = await query({}, request) as SessionSearchResult;
    expect(callCore).toHaveBeenCalledExactlyOnceWith("search.query", {
      hostIds: ["prod-1"], query: "panic", agents: ["codex"], sort: "newest", limit: 2,
    });
    expect(result).toStrictEqual({
      source: request.source, outcome: "searched", truncated: true,
      hits: hits.map((item) => ({
        ...item, source: request.source, snippet: [{ text: "thread " }, { text: "panic", mark: true }],
      })),
    });
    const target: HostSnapshot = {
      host: { id: "prod-1", displayName: "Production", address: "prod.example", sshPort: 22, username: "dev",
        authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
      runtimeState: "online", sessions: [],
    };
    expect(hostForSource(result.hits[0].source, [target], "dev")).toBe(target);
    expect(resumeCommand(result.hits[0])).toBe("codex resume session-1");
    expect(legacy).not.toHaveBeenCalled();
    expect(await query({}, request)).toBe(legacyResult);
    expect(legacy).toHaveBeenCalledExactlyOnceWith({}, request);
    router.dispose();
  });

  it("leaves local recent results local and omits null metadata and empty snippets", () => {
    const args = [{ source: "local", query: "" }];
    expect(route.buildParams!(args)).toStrictEqual({ query: "" });
    const recent = { source: "local", agent: "claude", sessionId: "session-3", path: "/log", title: "Recent", messageCount: 1, score: 0 };
    const hits = [{ ...recent, cwd: null, role: null, at: null, createdAt: null, updatedAt: null, anchor: null, snippet: [] }];
    expect(route.adaptResult!({ hosts: [{ ...host, source: "local", hits }], hits, truncated: false }, args))
      .toStrictEqual({ source: "local", outcome: "searched", hits: [recent], truncated: false });
  });

  it("keeps a remote host named local on Node and strips exactly one prefix from other host IDs", () => {
    expect(route.matchArgs!([{ source: "host:local", query: "" }])).toBe(false);
    expect(route.matchArgs!([{ source: "local", query: "" }])).toBe(true);
    const args = [{ source: "host:host:prod-1", query: "" }];
    expect(route.matchArgs!(args)).toBe(true);
    expect(route.buildParams!(args)).toStrictEqual({ hostIds: ["host:prod-1"], query: "" });
    const empty = { source: "host:prod-1", hits: [], truncated: false, error: null };
    expect(route.adaptResult!({ hosts: [empty], hits: [], truncated: false }, args)).toStrictEqual({
      source: "host:host:prod-1", outcome: "searched", hits: [], truncated: false,
    });
  });

  it("keeps the requested host's complete page separate from the ranked aggregate and other hosts' errors", () => {
    const args = [{ ...request, hostIds: ["down", "prod-1", "local"], sort: "relevance" }];
    expect(route.buildParams!(args)).toStrictEqual({
      hostIds: args[0].hostIds, query: "panic", agents: ["codex"], sort: "relevance", limit: 2,
    });
    const other = { ...hit, source: "local" };
    const hosts = [
      { source: "down", hits: [], error: { code: "TIMEOUT" }, truncated: false },
      { ...host, truncated: true },
      { source: "local", hits: [other], error: null, truncated: false },
    ];
    expect(route.adaptResult!({ hosts, hits: [other], truncated: true }, args)).toMatchObject({
      source: "host:prod-1", outcome: "searched", truncated: true, hits: [{ source: "host:prod-1", sessionId: hit.sessionId }],
    });
  });

  it.each([
    ["TIMEOUT", "Remote search command failed", "failed", "timeout"],
    ["UNAVAILABLE", "Remote search command failed", "unreachable", "disconnected"],
    ["NOT_FOUND", "Remote search command failed", "unreachable", "offline"],
    ["UNAVAILABLE", "Remote session search failed", "failed", "no-sqlite"],
    ["FORBIDDEN", "Remote session search failed", "failed", "unsafe"],
    ["CONFLICT", "Remote session search failed", "failed", "busy"],
    ["DATABASE_ERROR", "Remote session search failed", "failed", "index"],
    ["PROTOCOL_ERROR", "Invalid remote search response", "failed", "bad-output"],
    ["IO_ERROR", "Remote search command failed", "failed", "failed"],
  ])("maps a host's %s (%s) to %s / %s", (code, message, outcome, problem) => {
    const error = { code, message, retryable: false };
    const result = { hosts: [{ ...host, hits: [], error }], hits: [], truncated: false };
    expect(route.adaptResult!(result, [request])).toStrictEqual({
      source: request.source, outcome, hits: [],
      problem: { code: problem, at: expect.any(Number), ...(problem === "failed" ? { detail: message } : {}) },
    });
  });

  it("never attributes a different host's hit to the requested computer", () => {
    const hits = [{ ...hit, source: "other" }];
    expect(route.adaptResult!({ hosts: [{ ...host, hits }], hits, truncated: false }, [request])).toStrictEqual({
      source: request.source, outcome: "failed", hits: [], problem: { code: "bad-output", at: expect.any(Number) },
    });
  });
});
