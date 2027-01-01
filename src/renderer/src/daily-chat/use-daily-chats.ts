import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { z } from "zod";
import type { ComposerAttachment } from "../../../shared/attachments";
import { catalogText, modelVariantsSchema } from "../../../shared/model-catalog-cache";
import { reasoningEfforts, type ReasoningEffort } from "../../../shared/bot-contracts";
import {
  compareDailyChatSummaries, dailyChatChannels, type DailyChatInvokeContract, type DailyChatModelOption,
  type DailyChatPermission, type DailyChatSnapshotPatch, type DailyChatSummary, type DailyChatSummaryPatch,
} from "../../../shared/daily-chat";
import { revokeOwnedAttachmentPreview } from "../attachments/attachment-client";
import { readCatalogStorage, subscribeModelOptions, writeCatalogStorage, type CatalogBridge } from "../lib/model-catalog-store";

type Channel = keyof DailyChatInvokeContract;
type Listener<Patch> = (listener: (patch: Patch) => void) => () => void;
type DailyChatSubscriptions = {
  onDailyChatSummaryPatch?: Listener<DailyChatSummaryPatch>;
  onDailyChatSnapshotPatch?: Listener<DailyChatSnapshotPatch>;
};

export type DailyChatClient = DailyChatSubscriptions & {
  [Key in keyof typeof dailyChatChannels]: (
    request: DailyChatInvokeContract[(typeof dailyChatChannels)[Key]]["request"],
  ) => Promise<DailyChatInvokeContract[(typeof dailyChatChannels)[Key]]["response"]>;
};

export function dailyChatError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

/** Body portals are outside the layout element that owns the skin variables. */
export function dailyChatOverlaySkin(anchor: Element | null): CSSProperties | undefined {
  const layout = anchor?.closest(".hub-layout[data-skin]");
  if (!layout) return undefined;
  const skin = getComputedStyle(layout);
  return {
    "--mac-text": skin.getPropertyValue("--skin-text"),
    "--mac-secondary": skin.getPropertyValue("--skin-muted"),
    "--mac-elevated": skin.getPropertyValue("--skin-card"),
    "--mac-menu": skin.getPropertyValue("--skin-card"),
    "--mac-separator": skin.getPropertyValue("--skin-border"),
    "--mac-field-border": skin.getPropertyValue("--skin-border"),
  } as CSSProperties;
}

function invoke<Key extends Channel>(channel: Key) {
  return async (request: DailyChatInvokeContract[Key]["request"]): Promise<DailyChatInvokeContract[Key]["response"]> => {
    try {
      const bridge = globalThis.window?.moshi;
      if (!bridge) throw new Error("ELO IPC is unavailable");
      return await bridge.invoke<DailyChatInvokeContract[Key]["response"]>(channel, request);
    } catch (error) {
      throw new Error(dailyChatError(error));
    }
  };
}

function subscribe<Key extends keyof DailyChatSubscriptions>(
  key: Key,
  listener: Parameters<NonNullable<DailyChatSubscriptions[Key]>>[0],
): () => void {
  const bridge = globalThis.window?.moshi as DailyChatSubscriptions | undefined;
  const subscription = bridge?.[key] as ((callback: typeof listener) => () => void) | undefined;
  return typeof subscription === "function" ? subscription.call(bridge, listener) : () => {};
}

export const dailyChatClient: DailyChatClient = {
  list: invoke(dailyChatChannels.list),
  models: invoke(dailyChatChannels.models),
  snapshot: invoke(dailyChatChannels.snapshot),
  createAndSend: invoke(dailyChatChannels.createAndSend),
  send: invoke(dailyChatChannels.send),
  stop: invoke(dailyChatChannels.stop),
  recover: invoke(dailyChatChannels.recover),
  answer: invoke(dailyChatChannels.answer),
  rename: invoke(dailyChatChannels.rename),
  pin: invoke(dailyChatChannels.pin),
  markRead: invoke(dailyChatChannels.markRead),
  delete: invoke(dailyChatChannels.delete),
  promotePreview: invoke(dailyChatChannels.promotePreview),
  promoteExecute: invoke(dailyChatChannels.promoteExecute),
  onDailyChatSummaryPatch: (listener) => subscribe("onDailyChatSummaryPatch", listener),
  onDailyChatSnapshotPatch: (listener) => subscribe("onDailyChatSnapshotPatch", listener),
};

const defaultsKey = "moshi-hub.daily-chat.defaults.v1";

export interface DailyChatDefaults {
  modelId?: string;
  effort: ReasoningEffort;
}

function readDefaults(): DailyChatDefaults {
  try {
    const saved = JSON.parse(window.localStorage.getItem(defaultsKey) ?? "null") as Partial<DailyChatDefaults> | null;
    return {
      modelId: catalogText.safeParse(saved?.modelId).data,
      effort: saved?.effort && reasoningEfforts.includes(saved.effort) ? saved.effort : "auto",
    };
  } catch {
    return { effort: "auto" };
  }
}

export interface DailyChatDraft {
  draftText: string;
  images: readonly { id: string; file: File; previewUrl?: string }[];
  attachments: readonly ComposerAttachment[];
  modelId?: string;
  effort: ReasoningEffort;
  permission: DailyChatPermission;
  sending: boolean;
  clientMessageId?: string;
  error?: string;
}

function createDrafts() {
  const drafts = new Map<string, DailyChatDraft>();
  const listeners = new Set<() => void>();
  return {
    get: (id: string) => drafts.get(id),
    set(id: string, draft?: DailyChatDraft): void {
      const previous = drafts.get(id);
      if (previous && previous.images !== draft?.images) {
        for (const image of previous.images) {
          if (!draft?.images.includes(image)) revokeOwnedAttachmentPreview({ ...image, ownsPreviewUrl: true });
        }
      }
      if (draft) drafts.set(id, draft);
      else {
        previous?.attachments.forEach(revokeOwnedAttachmentPreview);
        drafts.delete(id);
      }
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

interface SummaryState {
  chats: DailyChatSummary[];
  summaryVersion?: number;
  loading: boolean;
  error?: string;
}

const initialSummary: SummaryState = { chats: [], loading: true };

function summaryPosition(sorted: readonly DailyChatSummary[], chat: DailyChatSummary): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (compareDailyChatSummaries(sorted[middle]!, chat) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

function createSummarySync(client: DailyChatClient, publish: (state: SummaryState) => void) {
  const chats = new Map<string, DailyChatSummary>();
  let ordered: DailyChatSummary[] = [];
  const pending = new Map<number, DailyChatSummaryPatch>();
  let version: number | undefined;
  let versionHint = -1;
  let refreshing = false;
  let stopped = false;

  const emit = (error?: string): void => {
    publish({ chats: ordered, summaryVersion: version, loading: refreshing && version === undefined, error });
  };
  const replace = (list: DailyChatSummary[], nextVersion: number): void => {
    chats.clear();
    for (const chat of list) chats.set(chat.id, chat);
    ordered = Array.from(chats.values()).sort(compareDailyChatSummaries);
    version = nextVersion;
    for (const queued of pending.keys()) if (queued <= nextVersion) pending.delete(queued);
  };
  const applyPending = (): void => {
    if (version === undefined) return;
    let patch = pending.get(version + 1);
    if (!patch) return;
    const next = ordered.slice();
    const remove = (id: string): void => {
      const previous = chats.get(id);
      if (!previous) return;
      next.splice(summaryPosition(next, previous), 1);
      chats.delete(id);
    };
    while (patch) {
      if (patch.removeId !== undefined) remove(patch.removeId);
      const chat = patch.upsert;
      if (chat) {
        const previous = chats.get(chat.id);
        if (previous && compareDailyChatSummaries(previous, chat) === 0) {
          next[summaryPosition(next, previous)] = chat;
        } else {
          remove(chat.id);
          next.splice(summaryPosition(next, chat), 0, chat);
        }
        chats.set(chat.id, chat);
      }
      version = patch.summaryVersion;
      pending.delete(version);
      patch = pending.get(version + 1);
    }
    ordered = next;
  };
  const highestPending = (): number => Math.max(versionHint > (version ?? -1) ? versionHint : -1, ...pending.keys());
  const reload = async (): Promise<void> => {
    if (refreshing || stopped) return;
    const wanted = highestPending();
    refreshing = true;
    if (version === undefined) emit();
    try {
      const result = await client.list();
      if (stopped) return;
      if (version === undefined || result.summaryVersion >= version) replace(result.chats, result.summaryVersion);
      applyPending();
      refreshing = false;
      emit();
      // A gap discovered while the request was in flight can require one newer baseline.
      if (highestPending() > wanted) void reload();
    } catch (error) {
      refreshing = false;
      if (!stopped) emit(dailyChatError(error));
    }
  };

  return {
    accept(patch: DailyChatSummaryPatch): void {
      if (stopped || (version !== undefined && patch.summaryVersion <= version)) return;
      if (patch.fullList) replace(patch.fullList, patch.summaryVersion);
      else pending.set(patch.summaryVersion, patch);
      applyPending();
      if (version !== undefined) emit();
      if (highestPending() >= 0) void reload();
    },
    confirmVersion(confirmed: number): void {
      if (stopped || (version !== undefined && confirmed <= version)) return;
      // A no-op or delayed mutation can report a version owned by another chat's patch.
      versionHint = Math.max(versionHint, confirmed);
      void reload();
    },
    reload,
    stop(): void { stopped = true; },
  };
}

interface ModelState {
  models?: DailyChatModelOption[];
  modelsLoading: boolean;
  modelsError?: string;
}

const modelKey = "elo.daily-chat-models.v1";
const cliProvider = z.enum(["codex", "claude", "gemini", "antigravity", "opencode"]);
const apiProvider = z.enum(["deepseek", "openai", "gemini", "custom"]);
const dailyModelsSchema = z.array(z.strictObject({
  id: catalogText, model: catalogText, label: catalogText, labelEn: catalogText.optional(),
  provider: z.union([cliProvider, apiProvider]), driver: z.union([cliProvider, z.literal("api")]),
  providerLabel: catalogText, providerLabelEn: catalogText, variants: modelVariantsSchema.optional(),
  status: z.enum(["ready", "candidate", "unavailable", "unconfigured"]),
  isDefault: z.boolean().optional(), unavailableReason: catalogText.optional(),
  binding: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("cli"), provider: cliProvider, accountId: catalogText, accountLabel: catalogText.optional(),
      model: catalogText.optional(), effort: z.enum(reasoningEfforts).optional() }),
    z.strictObject({ kind: z.literal("api"), provider: apiProvider, model: catalogText,
      endpointFingerprint: catalogText, endpointHost: catalogText.regex(/^[a-z0-9.:[\]_-]+$/iu) }),
  ]),
  capabilities: z.strictObject({
    supportsEffort: z.boolean(), supportedEfforts: z.array(z.enum(reasoningEfforts)),
    supportsImages: z.boolean(), supportsTools: z.boolean(), resumeMode: z.enum(["native", "local-jsonl"]),
  }),
}).refine(({ provider, model, driver, binding }) => binding.provider === provider && (binding.model ?? "") === model
  && driver === (binding.kind === "api" ? "api" : provider)));

function createModelCache(client: DailyChatClient, bridge?: CatalogBridge) {
  const restored = bridge && readCatalogStorage(bridge, modelKey, dailyModelsSchema);
  // A catalog saved before the ACP migration still marks agy as a text-only CLI.
  for (const model of restored ?? []) {
    if (model.driver === "antigravity" && model.capabilities.resumeMode === "local-jsonl") {
      model.capabilities = { ...model.capabilities, supportsImages: true, supportsTools: true, resumeMode: "native" };
    }
  }
  let state: ModelState = { models: restored, modelsLoading: false };
  let pending: { request: Promise<DailyChatModelOption[]>; refresh: boolean } | undefined;
  let checkedAt: number | undefined;
  let queuedRefresh: Promise<DailyChatModelOption[]> | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: ModelState): void => {
    state = next;
    listeners.forEach((listener) => listener());
  };
  const load = (refresh = false): Promise<DailyChatModelOption[]> => {
    if (pending && (!refresh || pending.refresh)) return pending.request;
    if (pending && !bridge) {
      // Preserve the sequential refresh contract for injected clients.
      queuedRefresh ??= pending.request.catch(() => {}).then(() => {
        queuedRefresh = undefined;
        return load(true);
      });
      return queuedRefresh;
    }
    const age = checkedAt === undefined ? Infinity : Date.now() - checkedAt;
    if (!refresh && state.models && (!bridge || (age >= 0 && age < 15_000))) return Promise.resolve(state.models);
    const request: Promise<DailyChatModelOption[]> = Promise.resolve()
      .then(() => client.models(refresh ? { refresh: true } : undefined)).then((result) => {
        if (pending?.request !== request) return state.models ?? [];
        const models = bridge ? dailyModelsSchema.parse(result.models) : result.models;
        if (bridge && !models.length && state.models?.length) {
          if (state.modelsLoading) publish({ ...state, modelsLoading: false });
          return state.models;
        }
        checkedAt = Date.now();
        const changed = JSON.stringify(models) !== JSON.stringify(state.models);
        if (bridge && changed) writeCatalogStorage(bridge, modelKey, models, dailyModelsSchema);
        if (changed || state.modelsLoading || state.modelsError) publish({ models, modelsLoading: false });
        return models;
      }).catch((error: unknown) => {
        if (pending?.request !== request) return state.models ?? [];
        if (!state.models || refresh || state.modelsLoading) {
          publish({ ...state, modelsLoading: false, modelsError: dailyChatError(error) });
        }
        throw error;
      }).finally(() => { if (pending?.request === request) pending = undefined; });
    pending = { request, refresh };
    if (!state.models || refresh) publish({ models: state.models, modelsLoading: true });
    return request;
  };
  // Main has invalidated its snapshot. Detach older reads immediately, including stalled refreshes.
  let queuedUpdate = false;
  const revalidate = (): void => {
    if (queuedUpdate) return;
    checkedAt = undefined;
    pending = undefined;
    queuedUpdate = true;
    queueMicrotask(() => {
      queuedUpdate = false;
      if (listeners.size) void load().catch(() => undefined);
    });
  };
  return {
    load, revalidate,
    getSnapshot: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

const dailyCaches = new WeakMap<object, ReturnType<typeof createModelCache>>();

function modelCacheFor(client: DailyChatClient, bridge?: CatalogBridge) {
  if (!bridge) return createModelCache(client);
  let cache = dailyCaches.get(bridge);
  if (!cache) {
    cache = createModelCache(client, bridge);
    dailyCaches.set(bridge, cache);
  }
  return cache;
}

export function useDailyChats(client: DailyChatClient = dailyChatClient) {
  const [summary, setSummary] = useState(initialSummary);
  const [defaults, setDefaults] = useState(readDefaults);
  const [drafts] = useState(createDrafts);
  const sync = useRef<ReturnType<typeof createSummarySync>>(undefined);
  const bridge = client === dailyChatClient && typeof window.moshi?.onModelOptionsUpdated === "function" ? window.moshi : undefined;
  const modelCache = useMemo(() => modelCacheFor(client, bridge), [client, bridge]);
  const models = useSyncExternalStore(modelCache.subscribe, modelCache.getSnapshot);
  useEffect(() => {
    if (!bridge) return;
    const unsubscribe = subscribeModelOptions(bridge, modelCache.revalidate);
    const stopInvalidations = bridge.onDailyChatModelsInvalidated?.(modelCache.revalidate);
    void modelCache.load().catch(() => undefined);
    return () => { unsubscribe(); stopInvalidations?.(); };
  }, [bridge, modelCache]);

  useEffect(() => {
    const source = createSummarySync(client, setSummary);
    sync.current = source;
    const stopListening = client.onDailyChatSummaryPatch?.(source.accept);
    void source.reload();
    return () => {
      source.stop();
      stopListening?.();
      sync.current = undefined;
    };
  }, [client]);

  const updateDefaults = useCallback((next: DailyChatDefaults): void => {
    setDefaults(next);
    const saved = { modelId: catalogText.safeParse(next.modelId).data, effort: next.effort };
    try { window.localStorage.setItem(defaultsKey, JSON.stringify(saved)); } catch { /* Storage is optional. */ }
  }, []);
  const reload = useCallback(() => sync.current?.reload() ?? Promise.resolve(), []);

  const operations = useMemo(() => {
    async function mutate<Result extends { summaryVersion: number }>(
      request: () => Promise<Result>,
    ): Promise<Result> {
      const source = sync.current;
      const result = await request();
      source?.confirmVersion(result.summaryVersion);
      return result;
    }

    return {
      createAndSend: (request: Parameters<DailyChatClient["createAndSend"]>[0]) => mutate(() => client.createAndSend(request)),
      rename: (chatId: string, title: string) => mutate(() => client.rename({ chatId, title })),
      pin: (chatId: string, pinned: boolean) => mutate(() => client.pin({ chatId, pinned })),
      markRead: (chatId: string, readReplySeq: number) => mutate(() => client.markRead({ chatId, readReplySeq })),
      delete: (chatId: string) => mutate(() => client.delete({ chatId })),
      promotePreview: (request: Parameters<DailyChatClient["promotePreview"]>[0]) => client.promotePreview(request),
      async promoteExecute(request: Parameters<DailyChatClient["promoteExecute"]>[0]) {
        const source = sync.current;
        const result = await client.promoteExecute(request);
        if (result.handoffSent) source?.confirmVersion(result.summaryVersion);
        return result;
      },
    };
  }, [client]);
  return { ...summary, ...models, client, defaults, drafts, updateDefaults, loadModels: modelCache.load, reload, ...operations };
}

export type DailyChats = ReturnType<typeof useDailyChats>;
