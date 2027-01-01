// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentCatalogChannels, type AgentDetection } from "../../../shared/agent-launch-defaults";
import { botChannels, type BrainModelOption } from "../../../shared/bot-contracts";
import { customAgentChannels } from "../../../shared/custom-agents";
import {
  acceptLaunchDefaults, getCachedAgentDetection, getCachedCustomAgents, getCachedLaunchDefaults, getCachedModelOptions,
  loadAgentDetection, loadCustomAgents, loadLaunchDefaults, loadModelOptions,
  subscribeAgentDetection, subscribeLaunchDefaults, subscribeModelOptions,
} from "./model-catalog-store";

const rows: BrainModelOption[] = [
  { provider: "antigravity", id: "neon", label: "Neon", supportedEfforts: ["high"], variants: { high: "neon-high" } },
];
const host: AgentDetection = { hostId: "a", installed: ["claude"], checkedAt: "2026-12-31T12:00:00Z" };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fixture() {
  let pushModels!: (value: BrainModelOption[]) => void;
  let pushDetection!: (value: AgentDetection) => void;
  const bridge = {
    invoke: vi.fn(),
    onModelOptionsUpdated: vi.fn((listener) => { pushModels = listener; return vi.fn(); }),
    onAgentDetectionUpdated: vi.fn((listener) => { pushDetection = listener; return vi.fn(); }),
  };
  return { bridge, models: (value: BrainModelOption[]) => pushModels(value), detect: (value: AgentDetection) => pushDetection(value) };
}

let stored: Map<string, string>;
beforeEach(() => {
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("desktop model catalog store", () => {
  it("isolates bridges, registers once, deduplicates requests and targets only changed host snapshots", async () => {
    const { bridge, models, detect } = fixture();
    bridge.invoke.mockResolvedValueOnce(rows).mockResolvedValueOnce(host);
    const first = vi.fn();
    const second = vi.fn();
    const other = vi.fn();
    const stop = subscribeModelOptions(bridge, first);
    subscribeModelOptions(bridge, second);
    subscribeAgentDetection(bridge, "a", first);
    subscribeAgentDetection(bridge, "b", other);
    const request = loadModelOptions(bridge);
    expect(loadModelOptions(bridge)).toBe(request);
    const detection = loadAgentDetection(bridge, "a");
    expect(loadAgentDetection(bridge, "a")).toBe(detection);
    await Promise.all([request, detection]);
    await loadModelOptions(bridge);
    await loadAgentDetection(bridge, "a");
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
    expect(bridge.onModelOptionsUpdated).toHaveBeenCalledOnce();
    expect(bridge.onAgentDetectionUpdated).toHaveBeenCalledOnce();
    models(structuredClone(rows));
    detect(structuredClone(host));
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    stop();
    models([{ ...rows[0], label: "Changed" }]);
    detect({ ...host, hostId: "b" });
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledOnce();
    expect(getCachedModelOptions(fixture().bridge)).toBeUndefined();
    expect(stored.size).toBe(0);
  });

  it("hydrates only a real event bridge and persists only safe picker metadata", async () => {
    const { bridge } = fixture();
    vi.stubGlobal("moshi", bridge);
    bridge.invoke.mockImplementation(async (channel: string) => {
      if (channel === botChannels.modelOptions) return rows;
      if (channel === agentCatalogChannels.detect) return host;
      if (channel === agentCatalogChannels.defaultsGet) return { defaultAgent: "claude",
        agents: { claude: { model: "opus", extraArgs: "--secret", permission: "full", env: { KEY: "secret" } } } };
      if (channel === customAgentChannels.list) return [{ id: "test", displayName: "Test", protocol: "cli", command: "test", args: ["secret"] }];
    });
    await Promise.all([loadModelOptions(bridge), loadAgentDetection(bridge, "a"), loadLaunchDefaults(bridge),
      loadCustomAgents(bridge), loadLaunchDefaults(bridge), loadCustomAgents(bridge)]);
    expect(bridge.invoke).toHaveBeenCalledTimes(4);
    expect([...stored.values()].join("")).not.toMatch(/secret|permission/u);
    const stub = { invoke: vi.fn() };
    vi.stubGlobal("moshi", stub);
    expect(getCachedModelOptions(stub)).toBeUndefined();
    const next = fixture().bridge;
    vi.stubGlobal("moshi", next);
    expect(getCachedModelOptions(next)).toEqual(rows);
    expect(getCachedAgentDetection(next, "a")).toEqual(host);
    expect(getCachedAgentDetection(next, "b")).toBeUndefined();
    expect(getCachedLaunchDefaults(next)).toEqual({ defaultAgent: "claude", agents: { claude: { model: "opus" } } });
    expect(getCachedCustomAgents(next)).toMatchObject([{ id: "test", displayName: "Test", protocol: "cli" }]);
    next.invoke.mockRejectedValueOnce(Error("offline"));
    await expect(loadModelOptions(next)).rejects.toThrow("offline");
    expect(getCachedModelOptions(next)).toEqual(rows);
  });

  it("rejects malformed persisted entries and retains a valid snapshot if storage or a refresh fails", async () => {
    const { bridge } = fixture();
    vi.stubGlobal("moshi", bridge);
    stored.set("elo.model-catalog-cache.v1", JSON.stringify([{ ...rows[0], variants: { high: 0 } }]));
    stored.set("elo.agent-detection-cache.v1", JSON.stringify([{ ...host, installed: ["unknown"] }]));
    stored.set("elo.agent-picker-defaults.v1", "{");
    expect(getCachedModelOptions(bridge)).toBeUndefined();
    expect(getCachedAgentDetection(bridge, "a")).toBeUndefined();
    expect(getCachedLaunchDefaults(bridge)).toBeUndefined();
    expect(stored.size).toBe(0);
    vi.stubGlobal("localStorage", { setItem: () => { throw new Error("quota"); } });
    bridge.invoke.mockResolvedValueOnce(rows).mockResolvedValueOnce(host)
      .mockResolvedValueOnce({ ...host, error: "offline", installed: [] });
    await loadModelOptions(bridge);
    await loadAgentDetection(bridge, "a");
    await loadAgentDetection(bridge, "a", { refresh: true });
    expect(getCachedModelOptions(bridge)).toEqual(rows);
    expect(getCachedAgentDetection(bridge, "a")).toEqual(host);
  });

  it("keeps stale data visible and ignores late IPC responses after a newer push or forced refresh", async () => {
    const { bridge, models, detect } = fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    bridge.invoke.mockResolvedValueOnce(rows).mockResolvedValueOnce(host);
    await loadModelOptions(bridge);
    await loadAgentDetection(bridge, "a");
    clock.mockReturnValue(70_000);
    let late!: (value: BrainModelOption[]) => void;
    bridge.invoke.mockReturnValueOnce(new Promise((resolve) => { late = resolve; })).mockResolvedValueOnce(host);
    const stale = loadModelOptions(bridge);
    const pending = loadAgentDetection(bridge, "a");
    expect(getCachedModelOptions(bridge)).toEqual(rows);
    expect(getCachedAgentDetection(bridge, "a")).toEqual(host);
    const next = [{ ...rows[0], label: "New" }];
    const installed: AgentDetection = { ...host, installed: ["gemini"] };
    models(next);
    detect(installed);
    late(rows);
    expect(await pending).toEqual(installed);
    expect(await stale).toEqual(next);
    bridge.invoke.mockResolvedValueOnce(rows);
    await loadModelOptions(bridge, { refresh: true });
    expect(bridge.invoke).toHaveBeenLastCalledWith(botChannels.modelOptions, { refresh: true });
    expect(getCachedModelOptions(bridge)).toEqual(rows);
  });

  it("does not turn pending into an empty installation or revive a host after it was forgotten", async () => {
    const { bridge, detect } = fixture();
    vi.stubGlobal("moshi", bridge);
    bridge.invoke.mockResolvedValueOnce({ hostId: "a", installed: [], checkedAt: "", pending: true });
    expect((await loadAgentDetection(bridge, "a")).pending).toBe(true);
    expect(getCachedAgentDetection(bridge, "a")).toBeUndefined();
    expect(stored.has("elo.agent-detection-cache.v1")).toBe(false);
    detect(host);
    detect({ ...host, hostId: "b" });
    const late = deferred<AgentDetection>();
    bridge.invoke.mockReturnValueOnce(late.promise);
    const request = loadAgentDetection(bridge, "a", { refresh: true });
    detect({ hostId: "a", installed: [], checkedAt: "", invalidated: true });
    late.resolve(host);
    await expect(request).rejects.toThrow("superseded");
    expect(getCachedAgentDetection(bridge, "a")).toBeUndefined();
    expect(JSON.parse(stored.get("elo.agent-detection-cache.v1")!)).toEqual([{ ...host, hostId: "b" }]);
    expect(getCachedAgentDetection(bridge, "b")?.installed).toEqual(["claude"]);
  });

  it("ignores late failures, invalid pushes and empty results without replacing a good model list", async () => {
    const { bridge, models } = fixture();
    vi.stubGlobal("moshi", bridge);
    const late = deferred<BrainModelOption[]>();
    bridge.invoke.mockReturnValueOnce(late.promise).mockResolvedValueOnce([]);
    const request = loadModelOptions(bridge);
    models(rows);
    late.reject(Error("outdated failure"));
    expect(await request).toEqual(rows);
    models([{ ...rows[0], label: "AGY_TOKEN=private" }]);
    models([{ ...rows[0], label: "run --key private" }]);
    models([{ ...rows[0], variants: { high: "Bearer private" } }]);
    models([{ ...rows[0], apiKey: "private" } as BrainModelOption]);
    expect(await loadModelOptions(bridge, { refresh: true })).toEqual(rows);
    expect(JSON.parse(stored.get("elo.model-catalog-cache.v1")!)).toEqual(rows);
  });

  it("applies a settings save over a pending read and rejects nested custom model payloads", async () => {
    const { bridge } = fixture();
    vi.stubGlobal("moshi", bridge);
    const listener = vi.fn();
    const stop = subscribeLaunchDefaults(bridge, listener);
    bridge.invoke.mockResolvedValueOnce({ agents: {}, defaultAgent: "claude" }).mockResolvedValueOnce([
      { id: "bad", displayName: "Bad", protocol: "openai-compatible", model: { token: "private" } },
    ]);
    const old = loadLaunchDefaults(bridge);
    const saved = { defaultAgent: "codex" as const, agents: { codex: { model: "team", extraArgs: "--key private" } } };
    acceptLaunchDefaults(bridge, saved);
    expect(await old).toEqual(saved);
    expect(listener).toHaveBeenCalledExactlyOnceWith(saved);
    stop();
    await expect(loadCustomAgents(bridge)).rejects.toThrow("Invalid custom Agent");
    bridge.invoke.mockResolvedValueOnce([{ id: "bad", displayName: "Bad", protocol: "cli", command: "run", args: { key: "private" } }]);
    await expect(loadCustomAgents(bridge)).rejects.toThrow("Invalid custom Agent");
    expect([...stored.values()].join("")).not.toContain("private");
    expect(JSON.parse(stored.get("elo.agent-picker-defaults.v1")!)).toEqual({
      defaultAgent: "codex", agents: { codex: { model: "team" } },
    });
  });

  it("detaches both IPC subscriptions at the end of the page lifetime", () => {
    const { bridge } = fixture();
    vi.stubGlobal("moshi", bridge);
    const stop = subscribeModelOptions(bridge, vi.fn());
    stop();
    window.dispatchEvent(new Event("pagehide"));
    expect(bridge.onModelOptionsUpdated.mock.results[0].value).toHaveBeenCalledOnce();
    expect(bridge.onAgentDetectionUpdated.mock.results[0].value).toHaveBeenCalledOnce();
  });
});
