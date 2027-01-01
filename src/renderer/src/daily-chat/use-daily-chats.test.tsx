// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dailyChatChannels, type DailyChatListResponse, type DailyChatModelOption, type DailyChatSummary, type DailyChatSummaryPatch,
} from "../../../shared/daily-chat";
import type { BrainModelOption } from "../../../shared/bot-contracts";
import { dailyChatClient, useDailyChats, type DailyChatClient } from "./use-daily-chats";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const binding = { kind: "api", provider: "openai", model: "test", endpointFingerprint: "example", endpointHost: "example.com" } as const;

function chat(id: string, day = "01", pinned = false): DailyChatSummary {
  return {
    id, binding, driver: "api", title: id, createdAt: "2026-12-01T00:00:00Z", updatedAt: `2026-12-${day}T00:00:00Z`,
    pinned, pinnedAt: pinned ? "2026-12-01T05:00:00Z" : undefined, status: "idle",
    lastReplySeq: 7, readReplySeq: 3, unread: true, hasPendingPrompt: false,
  };
}

function mockClient(baseline: DailyChatListResponse = { summaryVersion: 0, chats: [] }) {
  let onPatch: ((patch: DailyChatSummaryPatch) => void) | undefined;
  const stopListening = vi.fn(() => { onPatch = undefined; });
  const unused = async (): Promise<never> => { throw new Error("Unexpected request"); };
  const client = {
    list: vi.fn<DailyChatClient["list"]>().mockResolvedValue(baseline),
    models: vi.fn<DailyChatClient["models"]>().mockResolvedValue({ models: [] }),
    createAndSend: vi.fn<DailyChatClient["createAndSend"]>(unused),
    rename: vi.fn<DailyChatClient["rename"]>(unused),
    pin: vi.fn<DailyChatClient["pin"]>(unused),
    markRead: vi.fn<DailyChatClient["markRead"]>(unused),
    delete: vi.fn<DailyChatClient["delete"]>(unused),
    promotePreview: vi.fn<DailyChatClient["promotePreview"]>(unused),
    promoteExecute: vi.fn<DailyChatClient["promoteExecute"]>(unused),
    snapshot: unused, send: unused, stop: unused, recover: unused, answer: unused,
    onDailyChatSummaryPatch(listener: (patch: DailyChatSummaryPatch) => void) { onPatch = listener; return stopListening; },
  } satisfies DailyChatClient;
  return { client, stopListening, push: (patch: DailyChatSummaryPatch) => act(() => onPatch?.(patch)) };
}

describe("useDailyChats", () => {
  it("subscribes before the first list and deterministically deduplicates and sorts the baseline and buffered changes", async () => {
    const { client, push, stopListening } = mockClient();
    let finishList!: (result: DailyChatListResponse) => void;
    client.list.mockReturnValueOnce(new Promise((resolve) => { finishList = resolve; }));
    const { result, unmount } = renderHook(() => useDailyChats(client));

    push({ summaryVersion: 6, upsert: chat("new", "03") });
    finishList({ summaryVersion: 5, chats: [chat("older"), chat("b", "02"), chat("a", "02"), chat("pin", "01", true), chat("older", "04")] });
    await waitFor(() => expect(result.current.summaryVersion).toBe(6));
    expect(result.current.chats.map(({ id }) => id)).toEqual(["pin", "older", "new", "a", "b"]);
    expect(client.list).toHaveBeenCalledTimes(1);

    push({ summaryVersion: 7, removeId: "older" });
    push({ summaryVersion: 6, upsert: chat("older", "04") });
    expect(result.current.chats.map(({ id }) => id)).toEqual(["pin", "new", "a", "b"]);
    unmount();
    expect(stopListening).toHaveBeenCalledOnce();
  });

  it("refetches a version gap, replays newer edits, and accepts a fullList from any newer version", async () => {
    const { client, push } = mockClient({ summaryVersion: 1, chats: [chat("original")] });
    let finishList!: (result: DailyChatListResponse) => void;
    client.list.mockReturnValueOnce(Promise.resolve({ summaryVersion: 1, chats: [chat("original")] }))
      .mockReturnValueOnce(new Promise((resolve) => { finishList = resolve; }));
    const { result } = renderHook(() => useDailyChats(client));
    await waitFor(() => expect(result.current.summaryVersion).toBe(1));
    push({ summaryVersion: 4, upsert: chat("from-patch", "04") });
    push({ summaryVersion: 5, removeId: "original" });
    expect(client.list).toHaveBeenCalledTimes(2);

    finishList({ summaryVersion: 3, chats: [chat("original"), chat("from-list", "02")] });
    await waitFor(() => expect(result.current.chats.map(({ id }) => id)).toEqual(["from-patch", "from-list"]));
    expect(result.current.summaryVersion).toBe(5);
    push({ summaryVersion: 10, fullList: [chat("replacement"), chat("replacement", "03")] });
    expect(result.current.chats).toEqual([chat("replacement", "03")]);
    expect(client.list).toHaveBeenCalledTimes(2);
  });

  it("keeps an authoritative full list that arrives during a stale refetch", async () => {
    const { client, push } = mockClient({ summaryVersion: 1, chats: [] });
    let finishList!: (result: DailyChatListResponse) => void;
    const { result } = renderHook(() => useDailyChats(client));
    await waitFor(() => expect(result.current.summaryVersion).toBe(1));
    client.list.mockReturnValueOnce(new Promise((resolve) => { finishList = resolve; }));
    push({ summaryVersion: 3, upsert: chat("missed") });
    push({ summaryVersion: 8, fullList: [chat("authoritative")] });
    await act(async () => finishList({ summaryVersion: 3, chats: [chat("missed")] }));
    expect(result.current.summaryVersion).toBe(8);
    expect(result.current.chats).toEqual([chat("authoritative")]);
  });

  it("reconciles missing operation patches and sends the observed read watermark", async () => {
    const { client, push } = mockClient();
    const created = chat("created");
    const renamed = { ...created, title: "Renamed" };
    const pinned = { ...renamed, pinned: true };
    const updated = { ...pinned, unread: false, readReplySeq: 7 };
    client.createAndSend.mockResolvedValue({ chat: created, turnId: "turn", summaryVersion: 1 });
    client.rename.mockResolvedValue({ chat: renamed, summaryVersion: 2 });
    client.pin.mockResolvedValue({ chat: pinned, summaryVersion: 3 });
    client.markRead.mockResolvedValue({ chat: updated, summaryVersion: 4 });
    client.delete.mockResolvedValue({ summaryVersion: 5 });
    const { result } = renderHook(() => useDailyChats(client));
    await waitFor(() => expect(result.current.summaryVersion).toBe(0));
    client.list.mockResolvedValueOnce({ summaryVersion: 1, chats: [created] })
      .mockResolvedValueOnce({ summaryVersion: 2, chats: [renamed] })
      .mockResolvedValueOnce({ summaryVersion: 3, chats: [pinned] })
      .mockResolvedValueOnce({ summaryVersion: 4, chats: [updated] })
      .mockResolvedValueOnce({ summaryVersion: 5, chats: [] });
    await act(async () => { await result.current.createAndSend({ draftId: "draft", clientMessageId: "message", binding, text: "hello" }); });
    push({ summaryVersion: 1, upsert: created });
    expect(result.current.chats).toEqual([created]);
    await act(async () => { await result.current.rename(created.id, "Renamed"); });
    expect(result.current.chats[0].title).toBe("Renamed");
    await act(async () => { await result.current.pin(created.id, true); });
    expect(result.current.chats[0].pinned).toBe(true);
    await act(async () => { await result.current.markRead(created.id, created.lastReplySeq); });
    expect(client.markRead).toHaveBeenCalledWith({ chatId: created.id, readReplySeq: 7 });
    expect(result.current.chats).toEqual([updated]);
    await act(async () => { await result.current.delete(created.id); });
    expect(result.current.chats).toEqual([]);
  });

  it("keeps another chat's patch when a no-op operation acknowledges the same version", async () => {
    const first = chat("first");
    const second = chat("second");
    const renamed = { ...second, title: "New title" };
    const { client, push } = mockClient({ summaryVersion: 5, chats: [first, second] });
    const { result } = renderHook(() => useDailyChats(client));
    await waitFor(() => expect(result.current.summaryVersion).toBe(5));
    let finishList!: (response: DailyChatListResponse) => void;
    client.list.mockReturnValueOnce(new Promise((resolve) => { finishList = resolve; }));
    client.rename.mockResolvedValueOnce({ chat: first, summaryVersion: 6 });
    await act(async () => { await result.current.rename(first.id, first.title); });
    push({ summaryVersion: 6, upsert: renamed });
    expect(result.current.chats).toEqual([first, renamed]);
    await act(async () => finishList({ summaryVersion: 6, chats: [first, renamed] }));
  });

  it("loads the catalog on demand, deduplicates concurrent calls, and honors an explicit refresh", async () => {
    const { client } = mockClient();
    const model: DailyChatModelOption = {
      id: "m", label: "Test", model: "test", providerLabel: "OpenAI", providerLabelEn: "OpenAI",
      provider: "openai", driver: "api", binding, status: "ready",
      capabilities: { supportsEffort: false, supportedEfforts: [], supportsImages: true, supportsTools: false, resumeMode: "local-jsonl" },
    };
    client.models.mockResolvedValueOnce({ models: [model] });
    const { result, rerender } = renderHook(() => useDailyChats(client));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(client.models).not.toHaveBeenCalled();
    await act(async () => {
      const first = result.current.loadModels();
      expect(result.current.loadModels()).toBe(first);
      const refresh = result.current.loadModels(true);
      expect(result.current.loadModels(true)).toBe(refresh);
      await expect(first).resolves.toEqual([model]);
      await expect(refresh).resolves.toEqual([]);
    });
    rerender();
    await act(async () => { await expect(result.current.loadModels()).resolves.toEqual([]); });
    expect(client.models.mock.calls).toEqual([[undefined], [{ refresh: true }]]);
  });

  it("uses ACP capabilities on cached Antigravity rows while discovery is pending", async () => {
    const model: DailyChatModelOption = {
      id: "neon", label: "Neon", model: "neon", providerLabel: "Antigravity", providerLabelEn: "Antigravity",
      provider: "antigravity", driver: "antigravity", status: "ready",
      binding: { kind: "cli", provider: "antigravity", model: "neon", accountId: "system" },
      capabilities: { supportsEffort: true, supportedEfforts: ["high"], supportsImages: false, supportsTools: false, resumeMode: "local-jsonl" },
    };
    localStorage.setItem("elo.daily-chat-models.v1", JSON.stringify([model]));
    const capabilities = { ...model.capabilities, supportsImages: true, supportsTools: true, resumeMode: "native" };
    const models = vi.fn().mockResolvedValueOnce({ models: [], discoveryPending: true })
      .mockResolvedValue({ models: [{ ...model, capabilities, label: "Gemini Neon" }] });
    let invalidate!: () => void;
    vi.stubGlobal("moshi", {
      invoke: async (channel: string) => channel === dailyChatChannels.models ? models() : { summaryVersion: 0, chats: [] },
      onModelOptionsUpdated: () => vi.fn(),
      onDailyChatModelsInvalidated: (fn: () => void) => { invalidate = fn; return vi.fn(); },
    });
    const { result } = renderHook(() => useDailyChats());
    expect(result.current.models?.[0]).toMatchObject({ label: "Neon", capabilities });
    await act(async () => { await result.current.loadModels(); });
    expect(result.current.models?.[0]?.capabilities).toEqual(capabilities);
    act(() => invalidate());
    await waitFor(() => expect(result.current.models?.[0]).toMatchObject({ label: "Gemini Neon", capabilities }));
  });

  it("shows a persistent default catalog during reload and re-reads a pushed change without a forced refresh", async () => {
    const model: DailyChatModelOption = {
      id: "m", label: "Cached", model: binding.model, providerLabel: "OpenAI", providerLabelEn: "OpenAI",
      provider: "openai", driver: "api", binding, status: "ready",
      capabilities: { supportsEffort: false, supportedEfforts: [], supportsImages: true, supportsTools: false, resumeMode: "local-jsonl" },
    };
    localStorage.setItem("elo.daily-chat-models.v1", JSON.stringify([model]));
    let push!: (options: BrainModelOption[]) => void;
    let finish!: (response: { models: DailyChatModelOption[] }) => void;
    const models = vi.fn().mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue({ models: [{ ...model, label: "New" }] });
    const invoke = vi.fn(async (channel: string, input?: unknown) =>
      channel === dailyChatChannels.models ? models(input) : { summaryVersion: 0, chats: [] });
    vi.stubGlobal("moshi", { invoke, onModelOptionsUpdated: (fn: typeof push) => { push = fn; return vi.fn(); } });
    const { result, unmount } = renderHook(() => useDailyChats());
    expect(result.current.models).toEqual([model]);
    expect(result.current.modelsLoading).toBe(false);
    await waitFor(() => expect(models).toHaveBeenCalledOnce());
    const rows: BrainModelOption[] = [{ provider: "openai", id: "test", label: "New", supportedEfforts: [] }];
    act(() => { push(rows); push(rows); });
    // The old read can hang forever. It must neither gate nor overwrite the pushed refresh.
    await waitFor(() => expect(result.current.models?.[0].label).toBe("New"));
    await act(async () => finish({ models: [model] }));
    expect(result.current.models?.[0].label).toBe("New");
    expect(models.mock.calls).toEqual([[undefined], [undefined]]);
    expect(JSON.parse(localStorage.getItem("elo.daily-chat-models.v1")!)[0].label).toBe("New");
    unmount();
    localStorage.setItem("elo.daily-chat-models.v1", "invalid");
    const next = renderHook(() => useDailyChats());
    expect(next.result.current.models?.[0].label).toBe("New");
    await waitFor(() => expect(next.result.current.summaryVersion).toBe(0));
  });

  it("revalidates bindings even when active models are identical and keeps good rows on empty or unsafe refreshes", async () => {
    const model: DailyChatModelOption = {
      id: "m", label: "Cached", model: binding.model, providerLabel: "OpenAI", providerLabelEn: "OpenAI",
      provider: "openai", driver: "api", binding, status: "ready",
      capabilities: { supportsEffort: false, supportedEfforts: [], supportsImages: true, supportsTools: false, resumeMode: "local-jsonl" },
    };
    const next = { ...model, binding: { ...binding, endpointHost: "other.example" } };
    const models = vi.fn().mockResolvedValueOnce({ models: [model] }).mockResolvedValueOnce({ models: [next] })
      .mockResolvedValueOnce({ models: [] }).mockResolvedValueOnce({ models: [{ ...model, binding: { ...binding, token: "private" } }] });
    let invalidate!: () => void;
    const stop = vi.fn();
    vi.stubGlobal("moshi", {
      invoke: async (channel: string) => channel === dailyChatChannels.models ? models() : { summaryVersion: 0, chats: [] },
      onModelOptionsUpdated: () => vi.fn(),
      onDailyChatModelsInvalidated: (listener: () => void) => { invalidate = listener; return stop; },
    });
    const { result, unmount } = renderHook(() => useDailyChats());
    await waitFor(() => expect(result.current.models).toEqual([model]));
    await act(async () => { await result.current.loadModels(); });
    expect(models).toHaveBeenCalledOnce();
    act(() => { invalidate(); invalidate(); });
    await waitFor(() => expect(result.current.models).toEqual([next]));
    await act(async () => { await result.current.loadModels(true); });
    expect(result.current.modelsLoading).toBe(false);
    await act(async () => { await expect(result.current.loadModels(true)).rejects.toThrow(); });
    expect(result.current.models).toEqual([next]);
    expect(JSON.parse(localStorage.getItem("elo.daily-chat-models.v1")!)).toEqual([next]);
    unmount();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("remembers independent draft defaults and tolerates missing or invalid preload listeners", async () => {
    const { client } = mockClient();
    const { result, unmount } = renderHook(() => useDailyChats(client));
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.updateDefaults({ modelId: "sk-proj-private", effort: "high" }));
    expect(JSON.parse(localStorage.getItem("moshi-hub.daily-chat.defaults.v1")!)).toEqual({ effort: "high" });
    act(() => result.current.updateDefaults({ modelId: "codex-system", effort: "high" }));
    expect(JSON.parse(localStorage.getItem("moshi-hub.daily-chat.defaults.v1")!)).toEqual({ modelId: "codex-system", effort: "high" });
    unmount();

    const invoke = vi.fn().mockResolvedValue({ summaryVersion: 0, chats: [] });
    vi.stubGlobal("moshi", { invoke, onDailyChatSummaryPatch: true });
    const next = renderHook(() => useDailyChats());
    await waitFor(() => expect(next.result.current.summaryVersion).toBe(0));
    expect(next.result.current.defaults).toEqual({ modelId: "codex-system", effort: "high" });
    expect(invoke).toHaveBeenCalledWith(dailyChatChannels.list, undefined);
    expect(() => dailyChatClient.onDailyChatSnapshotPatch?.(() => {})()).not.toThrow();
  });
});
