import { z } from "zod";
import { terminalAgentIds } from "../../../shared/agent-catalog";
import {
  agentCatalogChannels, normalizeAgentLaunchDefaults, type AgentDetection, type AgentLaunchDefaults,
} from "../../../shared/agent-launch-defaults";
import { botChannels, type BrainModelOption } from "../../../shared/bot-contracts";
import { NEW_SESSION_EFFORTS } from "../../../shared/contracts";
import { customAgentChannels, type CustomAgentDto } from "../../../shared/custom-agents";
import { agentDetectionSchema, catalogText, modelOptionsSchema } from "../../../shared/model-catalog-cache";

export interface CatalogBridge {
  invoke<T>(channel: string, payload?: unknown): Promise<T>;
  onModelOptionsUpdated?(listener: (options: BrainModelOption[]) => void): () => void;
  onAgentDetectionUpdated?(listener: (result: AgentDetection) => void): () => void;
  customAgents?: { list(): Promise<CustomAgentDto[]> };
}

const modelKey = "elo.model-catalog-cache.v1";
const detectionKey = "elo.agent-detection-cache.v1";
const defaultsKey = "elo.agent-picker-defaults.v1";
const customKey = "elo.custom-agent-picker.v1";
const detectionsSchema = z.array(agentDetectionSchema);
const defaultsSchema = z.strictObject({
  defaultAgent: z.enum(terminalAgentIds).optional(),
  agents: z.partialRecord(z.enum(terminalAgentIds), z.strictObject({
    enabled: z.boolean().optional(), model: catalogText.optional(), effort: z.enum(NEW_SESSION_EFFORTS).optional(),
  })),
});
const customSchema = z.array(z.strictObject({
  id: catalogText.min(1), displayName: catalogText.min(1), protocol: z.enum(["cli", "acp", "openai-compatible"]), model: catalogText.optional(),
}));

function persistent(bridge: CatalogBridge): boolean {
  return typeof window !== "undefined" && bridge === window.moshi && typeof bridge.onModelOptionsUpdated === "function";
}

export function readCatalogStorage<T>(bridge: CatalogBridge, key: string, schema: z.ZodType<T>): T | undefined {
  if (!persistent(bridge)) return;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw !== null) return schema.parse(JSON.parse(raw));
  } catch {
    try { window.localStorage.removeItem(key); } catch { /* Storage may be unavailable. */ }
  }
}

export function writeCatalogStorage(bridge: CatalogBridge, key: string, value: unknown, schema: z.ZodType): void {
  if (!persistent(bridge)) return;
  try { window.localStorage.setItem(key, JSON.stringify(schema.parse(value))); } catch { /* Keep the in-memory copy. */ }
}

type Listener<T> = (value: T) => void;
type Entry<T> = {
  value?: T;
  checkedAt?: number;
  pending?: { promise: Promise<T>; refresh: boolean };
  listeners: Set<Listener<T>>;
};

interface BridgeCatalogState {
  models: Entry<BrainModelOption[]>;
  detections: Map<string, Entry<AgentDetection>>;
  defaults: Entry<AgentLaunchDefaults>;
  custom: Entry<CustomAgentDto[]>;
  connected: boolean;
}

const states = new WeakMap<object, BridgeCatalogState>();

function entry<T>(value?: T): Entry<T> {
  // Restored entries have no in-process timestamp: always revalidate on first use.
  return { value, listeners: new Set() };
}

function stateFor(bridge: CatalogBridge): BridgeCatalogState {
  let state = states.get(bridge);
  if (state) return state;
  const detected = readCatalogStorage(bridge, detectionKey, detectionsSchema) ?? [];
  const custom = readCatalogStorage(bridge, customKey, customSchema);
  state = {
    models: entry(readCatalogStorage(bridge, modelKey, modelOptionsSchema)),
    detections: new Map(detected.map((result) => [result.hostId, entry<AgentDetection>(result)])),
    defaults: entry<AgentLaunchDefaults>(readCatalogStorage(bridge, defaultsKey, defaultsSchema)),
    custom: entry(custom?.map(({ id, displayName, protocol, model }): CustomAgentDto => protocol === "openai-compatible"
      ? { id, displayName, protocol, model: model ?? "", baseUrl: "" }
      : { id, displayName, protocol, command: "", args: [] })),
    connected: false,
  };
  states.set(bridge, state);
  return state;
}

function detectionFor(state: BridgeCatalogState, hostId: string): Entry<AgentDetection> {
  let cached = state.detections.get(hostId);
  if (!cached) {
    cached = entry();
    state.detections.set(hostId, cached);
  }
  return cached;
}

function publish<T>(target: Entry<T>, value: T, save: Listener<T>): T {
  target.checkedAt = Date.now();
  // A push (even an unchanged one) supersedes a response already on its way from main.
  target.pending = undefined;
  if (target.value !== undefined && JSON.stringify(target.value) === JSON.stringify(value)) return target.value;
  target.value = value;
  save(value);
  target.listeners.forEach((listener) => listener(value));
  return value;
}

function acceptModels(bridge: CatalogBridge, state: BridgeCatalogState, value: BrainModelOption[]) {
  const models = modelOptionsSchema.parse(value);
  if (!models.length) return state.models.value ?? [];
  return publish(state.models, models, (rows) => writeCatalogStorage(bridge, modelKey, rows, modelOptionsSchema));
}

export type DetectionState = { hostId: string; loading: boolean; result?: AgentDetection; error?: string };

/** Pending is unknown, not an authoritative empty set. An error leaves the last successful rows usable. */
export function detectionState(previous: DetectionState | undefined, result: AgentDetection): DetectionState {
  const { hostId, error } = result;
  if (result.invalidated) return { hostId, loading: false };
  if (result.pending || error) {
    return { hostId, loading: Boolean(result.pending), error, result: previous?.hostId === hostId ? previous.result : undefined };
  }
  return { hostId, loading: false, result };
}

function acceptDetection(bridge: CatalogBridge, state: BridgeCatalogState, value: AgentDetection): AgentDetection {
  const hostId = agentDetectionSchema.shape.hostId.parse(value.hostId);
  const target = detectionFor(state, hostId);
  const save = () => {
    const saved = [...state.detections.values()].flatMap(({ value }) => value ? [value] : []);
    writeCatalogStorage(bridge, detectionKey, saved, detectionsSchema);
  };
  if (value.pending) return target.value ?? value;
  if (value.invalidated || value.error) {
    target.pending = undefined;
    target.checkedAt = undefined;
    if (value.invalidated) {
      target.value = undefined;
      save();
      if (!target.listeners.size) state.detections.delete(hostId);
    }
    target.listeners.forEach((listener) => listener(value));
    return value;
  }
  const result = agentDetectionSchema.parse({ ...value, checkedAt: value.checkedAt ?? "" });
  return publish(target, result, save);
}

// Keep one pair of listeners for the lifetime of the bridge, including between composer mounts.
function connect(bridge: CatalogBridge): BridgeCatalogState {
  const state = stateFor(bridge);
  if (state.connected) return state;
  state.connected = true;
  const stopModels = bridge.onModelOptionsUpdated?.((value) => {
    try { acceptModels(bridge, state, value); } catch { /* Keep the last valid snapshot. */ }
  });
  const stopDetection = bridge.onAgentDetectionUpdated?.((value) => {
    try { acceptDetection(bridge, state, value); } catch { /* Keep the last valid snapshot. */ }
  });
  if (persistent(bridge)) {
    window.addEventListener("pagehide", () => {
      stopModels?.();
      stopDetection?.();
      state.connected = false;
    }, { once: true });
  }
  return state;
}

function subscribe<T>(target: Entry<T>, listener: Listener<T>): () => void {
  target.listeners.add(listener);
  return () => { target.listeners.delete(listener); };
}

function load<T>(
  target: Entry<T>, refresh: boolean, ttl: number, fetch: () => Promise<T>, accept: (value: T) => T,
): Promise<T> {
  if (target.pending && (!refresh || target.pending.refresh)) return target.pending.promise;
  if (!refresh && target.checkedAt !== undefined && target.value !== undefined && Date.now() >= target.checkedAt && Date.now() - target.checkedAt < ttl) {
    return Promise.resolve(target.value);
  }
  const latest = (): T | Promise<T> => {
    if (target.pending) return target.pending.promise;
    if (target.value !== undefined) return target.value;
    throw new Error("Catalog request superseded");
  };
  const promise: Promise<T> = Promise.resolve().then(fetch).then(
    (value) => target.pending?.promise === promise ? accept(value) : latest(),
    (error: unknown) => {
      if (target.pending?.promise !== promise) return latest();
      throw error;
    },
  ).finally(() => {
    if (target.pending?.promise === promise) target.pending = undefined;
  });
  target.pending = { promise, refresh };
  return promise;
}

export function getCachedModelOptions(bridge?: CatalogBridge) {
  return bridge && stateFor(bridge).models.value;
}
export function getCachedAgentDetection(bridge: CatalogBridge | undefined, hostId?: string) {
  return bridge && hostId ? stateFor(bridge).detections.get(hostId)?.value : undefined;
}
export function getCachedLaunchDefaults(bridge?: CatalogBridge) {
  return bridge && stateFor(bridge).defaults.value;
}
export function getCachedCustomAgents(bridge?: CatalogBridge) {
  return bridge && stateFor(bridge).custom.value;
}

export function subscribeModelOptions(bridge: CatalogBridge, listener: Listener<BrainModelOption[]>) {
  return subscribe(connect(bridge).models, listener);
}
export function subscribeAgentDetection(bridge: CatalogBridge, hostId: string, listener: Listener<AgentDetection>) {
  return subscribe(detectionFor(connect(bridge), hostId), listener);
}

export function loadModelOptions(bridge: CatalogBridge, { refresh = false } = {}) {
  const state = connect(bridge);
  return load(state.models, refresh, 15_000,
    () => refresh ? bridge.invoke<BrainModelOption[]>(botChannels.modelOptions, { refresh: true })
      : bridge.invoke<BrainModelOption[]>(botChannels.modelOptions),
    (value) => acceptModels(bridge, state, value));
}

export function loadAgentDetection(bridge: CatalogBridge, hostId: string, { refresh = false } = {}) {
  const state = connect(bridge);
  return load(detectionFor(state, hostId), refresh, 60_000,
    () => bridge.invoke<AgentDetection>(agentCatalogChannels.detect, { hostId, ...(refresh ? { refresh: true } : {}) }),
    (value) => {
      if (value.hostId !== hostId) throw new Error("Agent detection returned a different host");
      return acceptDetection(bridge, state, value);
    });
}

export function acceptLaunchDefaults(bridge: CatalogBridge, value: AgentLaunchDefaults) {
  if (!value?.agents) throw new Error("Missing Agent launch defaults");
  return publish(stateFor(bridge).defaults, normalizeAgentLaunchDefaults(value), (defaults) => {
    // Only the fields needed for the picker. Never persist launch commands, environment or permission grants.
    const agents = Object.fromEntries(Object.entries(defaults.agents).map(([key, { enabled, model, effort }]) =>
      [key, { enabled, model, effort }]));
    writeCatalogStorage(bridge, defaultsKey, { agents, defaultAgent: defaults.defaultAgent }, defaultsSchema);
  });
}

export function subscribeLaunchDefaults(bridge: CatalogBridge, listener: Listener<AgentLaunchDefaults>) {
  return subscribe(stateFor(bridge).defaults, listener);
}

export function loadLaunchDefaults(bridge: CatalogBridge) {
  return load(stateFor(bridge).defaults, false, 0,
    () => bridge.invoke<AgentLaunchDefaults>(agentCatalogChannels.defaultsGet),
    (value) => acceptLaunchDefaults(bridge, value));
}

export function loadCustomAgents(bridge: CatalogBridge) {
  const target = stateFor(bridge).custom;
  return load(target, false, 0, () => bridge.customAgents?.list?.() ?? bridge.invoke<CustomAgentDto[]>(customAgentChannels.list),
    (value) => {
      if (!Array.isArray(value) || !value.every(isCustomAgent)) throw new Error("Invalid custom Agent list");
      return publish(target, value, (agents) => {
        writeCatalogStorage(bridge, customKey, agents.map((agent) => ({
          id: agent.id, displayName: agent.displayName, protocol: agent.protocol,
          ...(agent.protocol === "openai-compatible" ? { model: agent.model } : {}),
        })), customSchema);
      });
    });
}

export function isCustomAgent(entry: CustomAgentDto): boolean {
  if (!entry || typeof entry.id !== "string" || typeof entry.displayName !== "string") return false;
  if (entry.protocol === "openai-compatible") return typeof entry.model === "string";
  return (entry.protocol === "cli" || entry.protocol === "acp") && typeof entry.command === "string"
    && Array.isArray(entry.args) && entry.args.every((arg) => typeof arg === "string");
}
