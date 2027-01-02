import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { formatAttachmentsContextBlock } from "../../shared/attachments";
import { DAILY_CHAT_STORE_MAX_RECORDS, isNativeDailyChatDriver } from "../../shared/daily-chat";
import type {
  DailyChatAdapterContract, DailyChatAdapterOutcome, DailyChatAdapterTurn, DailyChatAdapterUpdate,
  DailyChatModelOption, DailyChatPromptAnswer, DailyChatRecord, DailyChatRecordUpdate,
  DailyChatStoreContract, DailyChatTargetBinding, DailyChatTranscriptEntry, DailyChatTranscriptUserEntry,
} from "../../shared/daily-chat";
import type { ChatEvent } from "../../shared/structured-chat";
import { DailyChatService, type DailyChatServiceDependencies } from "./daily-chat-service";
import { DailyChatStore } from "./daily-chat-store";
import type { DailyChatAutoTitleGenerator } from "./daily-chat-title";

const api: DailyChatTargetBinding = {
  kind: "api", provider: "openai", model: "api-model", endpointFingerprint: "original", endpointHost: "example.com",
};
const codex: DailyChatTargetBinding = { kind: "cli", provider: "codex", accountId: "system", model: "codex-model" };
const claude: DailyChatTargetBinding = { kind: "cli", provider: "claude", accountId: "system", model: "claude-model" };
const antigravity = { kind: "cli", provider: "antigravity", accountId: "system", model: "agy-model" } as const;
const localBindings = [
  { kind: "cli", provider: "gemini", accountId: "team", model: "gemini-cli" },
  { kind: "cli", provider: "opencode", accountId: "personal", model: "endpoint/model" },
  { kind: "api", provider: "gemini", model: "gemini-api", endpointFingerprint: "original", endpointHost: "example.com" },
] as const satisfies readonly DailyChatTargetBinding[];
const pageRecord = "00000000-0000-4000-8000-000000000002";

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

class TestStore implements DailyChatStoreContract {
  readonly records = new Map<string, DailyChatRecord>();
  readonly transcripts = new Map<string, DailyChatTranscriptEntry[]>();
  readonly tombstones = new Set<string>();
  readonly initialize = vi.fn(async () => {});
  readonly listRecords = vi.fn(async () => [...this.records.values()].filter(({ id }) => !this.tombstones.has(id)));
  readonly getRecord = vi.fn(async (id: string) => this.tombstones.has(id) ? undefined : this.records.get(id));
  readonly findByDraftId = vi.fn(async (id: string) => (await this.listRecords()).find((record) => record.draftId === id));
  readonly createRecord = vi.fn(async (record: DailyChatRecord, first: DailyChatTranscriptUserEntry) => {
    await this.appendTranscript(record.id, [first]);
    this.records.set(record.id, record);
    return record;
  });
  readonly updateRecord = vi.fn(async (id: string, update: DailyChatRecordUpdate) => {
    const record = this.records.get(id);
    if (!record || this.tombstones.has(id)) throw new Error("missing");
    const saved = { ...record, ...update };
    if (saved.autoTitlePending === undefined) delete saved.autoTitlePending;
    this.records.set(id, saved);
    return saved;
  });
  readonly appendTranscript = vi.fn(async (id: string, entries: readonly DailyChatTranscriptEntry[]) => {
    if (this.tombstones.has(id)) throw new Error("deleted");
    this.transcripts.set(id, [...(this.transcripts.get(id) ?? []), ...entries]);
  });
  readonly readTranscript = vi.fn(async (id: string, page?: { beforeCursor?: string; limit?: number }) => {
    const entries = this.transcripts.get(id) ?? [];
    const end = page?.beforeCursor === undefined ? entries.length : Number(page.beforeCursor);
    const start = Math.max(0, end - (page?.limit ?? Infinity));
    return { entries: entries.slice(start, end), ...(start ? { earlierCursor: String(start) } : {}) };
  });
  readonly findTurn = vi.fn(async (id: string, lookup: { turnId: string } | { clientMessageId: string }) =>
    (this.transcripts.get(id) ?? []).filter((entry) => "turnId" in lookup ? entry.turnId === lookup.turnId : entry.clientMessageId === lookup.clientMessageId));
  readonly ensureScratch = vi.fn(async (id: string) => {
    const scratchCwd = `/scratch/${id}`;
    this.records.set(id, { ...this.records.get(id)!, scratchCwd });
    return scratchCwd;
  });
  readonly deleteRecord = vi.fn(async (id: string, waitForExit: () => Promise<void>) => {
    this.tombstones.add(id);
    await waitForExit();
    this.records.delete(id);
    this.transcripts.delete(id);
  });
}

function testAdapter() {
  let pending: ReturnType<typeof gate<DailyChatAdapterOutcome>> | undefined;
  let emit: (update: DailyChatAdapterUpdate) => void;
  let running = false;
  return {
    sendTurn: vi.fn((_input: DailyChatAdapterTurn, update: (event: DailyChatAdapterUpdate) => void) => {
      running = true;
      emit = update;
      pending = gate<DailyChatAdapterOutcome>();
      return pending.promise;
    }),
    stopTurn: vi.fn(async (_turnId: string) => pending?.resolve({ state: "stopped" })),
    answerPrompt: vi.fn(async (_promptId: string, _answer: DailyChatPromptAnswer) => {}),
    close: vi.fn(async () => { running = false; pending?.resolve({ state: "interrupted" }); }),
    isRunning: vi.fn(() => running),
    update: (update: DailyChatAdapterUpdate) => emit(update),
    resolve: (outcome: DailyChatAdapterOutcome = { state: "completed" }) => pending?.resolve(outcome),
  } satisfies DailyChatAdapterContract & Record<string, unknown>;
}

function fixture(options: Partial<DailyChatServiceDependencies> = {}) {
  const store = new TestStore();
  const adapters = new Map<string, ReturnType<typeof testAdapter>>();
  const choices: DailyChatModelOption[] = [api, codex, claude, antigravity, ...localBindings].map((binding) => {
    const driver = binding.kind === "api" ? "api" : binding.provider;
    const native = isNativeDailyChatDriver(driver);
    return {
      id: `${binding.kind}:${binding.provider}`, driver, model: binding.model!,
      label: binding.model!, providerLabel: binding.provider, providerLabelEn: binding.provider, provider: binding.provider,
      status: "ready", binding, capabilities: {
        supportsImages: driver === "api" || driver === "codex" || driver === "antigravity", supportsTools: native,
        supportsEffort: native,
        supportedEfforts: ["auto", "high"], resumeMode: native ? "native" : "local-jsonl",
      },
    };
  });
  const models = vi.fn(async (_req?: { refresh?: boolean }) => ({ models: choices }));
  const createAdapter = vi.fn((_driver: string, record: DailyChatRecord) => {
    const adapter = testAdapter();
    adapters.set(record.id, adapter);
    return adapter;
  });
  const publishSummaryPatch = vi.fn<NonNullable<DailyChatServiceDependencies["publishSummaryPatch"]>>();
  const publishSnapshotPatch = vi.fn<NonNullable<DailyChatServiceDependencies["publishSnapshotPatch"]>>();
  const promoteDeps = {
    isLocalHost: vi.fn(() => false),
    prepareTargetDirectory: vi.fn(async () => "/project/worktree"),
    startWorkspaceChat: vi.fn<DailyChatServiceDependencies["promoteDeps"]["startWorkspaceChat"]>(async ({ directory, hostId }) => ({
      handoffSent: true,
      target: { kind: "workspace-chat", targetId: "target", hostId, cwd: directory, createdAt: "" },
    })),
    startTerminalSession: vi.fn<DailyChatServiceDependencies["promoteDeps"]["startTerminalSession"]>(),
  };
  let time = 0;
  const deps: DailyChatServiceDependencies = {
    store, models, createAdapter, publishSummaryPatch, publishSnapshotPatch, promoteDeps,
    now: () => new Date(++time * 1_000), ...options,
  };
  const service = new DailyChatService(deps);
  let next = 0;
  const request = (binding: DailyChatTargetBinding = api, text = "Initial goal") => ({
    draftId: `draft-${++next}`, clientMessageId: `msg-${next}`, binding, text,
  });
  const adapterFor = async (id: string, sends = 1) => {
    await vi.waitFor(() => expect(adapters.get(id)?.sendTurn).toHaveBeenCalledTimes(sends), { interval: 5 });
    return adapters.get(id)!;
  };
  return { service, deps, store, adapters, adapterFor, createAdapter, models, choices, publishSummaryPatch, publishSnapshotPatch, promoteDeps, request };
}

async function status(service: DailyChatService, chatId: string, value: string) {
  await vi.waitFor(async () => {
    expect((await service.list()).chats.find((chat) => chat.id === chatId)?.status).toBe(value);
  }, { interval: 5 });
}

function reply(adapter: ReturnType<typeof testAdapter>, id: string, text: string) {
  adapter.update({ kind: "events", upsert: [{ kind: "assistant", id, text }] });
}

function autoTitleFixture(options: Partial<DailyChatServiceDependencies> = {}) {
  const titleResults: Array<ReturnType<typeof gate<string | undefined>>> = [];
  const generateTitle = vi.fn<DailyChatAutoTitleGenerator>(() => {
    const result = gate<string | undefined>();
    titleResults.push(result);
    return result.promise;
  });
  return { ...fixture({ ...options, generateTitle }), generateTitle, titleResults };
}

async function completeReply(f: ReturnType<typeof fixture>, chatId: string, sends = 1) {
  const adapter = await f.adapterFor(chatId, sends);
  reply(adapter, `answer-${sends}`, "Visible answer");
  adapter.resolve();
  await status(f.service, chatId, "idle");
}

async function settleAutoTitle(service: DailyChatService) {
  // Let a resolved generator enqueue any write before waiting for the mutation queue.
  await new Promise<void>((resolve) => setImmediate(resolve));
  return service.list();
}

describe("DailyChatService", () => {
  const folder = {
    id: "dir", name: "Tree", hostPath: "/private/path/Tree", kind: "folder", category: "folder",
    sizeBytes: 25, entryCount: 1, sampleEntries: ["private.ts"],
  } as const;
  const photo = {
    id: "photo", name: "pic.png", hostPath: "/private/pic.png", kind: "image", category: "image",
    mimeType: "image/png", sizeBytes: 1, thumbnailDataUrl: "data:image/png;base64,AA==",
  } as const;
  const images = [{ name: photo.name, mimeType: photo.mimeType, data: "AA==" }];

  it("persists, deduplicates and retries attachment-only turns with compact events and clean title and promote text", async () => {
    const f = autoTitleFixture();
    const req = { ...f.request(api, ""), attachments: [folder, photo], images };
    const { chat, turnId } = await f.service.createAndSend(req);
    const adapter = await f.adapterFor(chat.id);
    expect(chat.title).toBe("Tree +1");
    expect(adapter.sendTurn.mock.calls[0][0]).toMatchObject({ text: "", images, attachments: [folder, photo] });
    expect(f.store.transcripts.get(chat.id)?.[0]).toMatchObject({ text: "", images, attachments: [folder, photo] });
    const { sampleEntries: _samples, ...summary } = folder;
    expect((await f.service.snapshot({ chatId: chat.id })).snapshot.events[0]).toMatchObject({
      id: `user:${turnId}`, text: "", attachments: [summary, photo],
    });
    expect((await f.service.createAndSend({ ...req, attachments: [summary, photo] })).turnId).toBe(turnId);
    for (const changed of [{ id: "other" }, { kind: "file" as const }, { name: "X" }, { sizeBytes: 10 }, { hostPath: "/other" }]) {
      await expect(f.service.createAndSend({ ...req, attachments: [{ ...folder, ...changed }, photo] })).rejects.toThrow("草稿内容已修改");
    }
    await completeReply(f, chat.id);
    await vi.waitFor(() => expect(f.generateTitle).toHaveBeenCalledWith(
      expect.objectContaining({ userText: "Tree +1", userImageCount: 1 }), api, expect.any(AbortSignal),
    ));
    f.titleResults[0].resolve(undefined);
    const send = { chatId: chat.id, clientMessageId: "second", text: "", attachments: [folder] };
    await expect(f.service.send({ ...send, attachments: [{ ...folder, hostPath: "relative" }] })).rejects.toThrow("路径");
    const second = await f.service.send(send);
    await f.adapterFor(chat.id, 2);
    adapter.resolve({ state: "failed", error: "Retry" });
    await status(f.service, chat.id, "error");
    await f.service.recover({ chatId: chat.id, turnId: second.turnId, action: "retry" });
    await f.adapterFor(chat.id, 3);
    expect(adapter.sendTurn.mock.calls[2][0]).toMatchObject({ text: "", attachments: [folder], attempt: 2 });
    await completeReply(f, chat.id, 3);
    const preview = await f.service.promotePreview({
      chatId: chat.id, hostId: "host", directory: "/project", createWorktree: false, targetMode: "workspace-chat", targetAgent: "codex",
    });
    expect(preview.handoffText).toContain("Tree +1");
    expect(preview.handoffText).not.toMatch(/private|AA==|附图|elo_attachments/u);
    await f.service.closeAll();
  });

  it("strips wire context from titles and handoff text", async () => {
    const f = autoTitleFixture();
    const text = "Explain this folder\n\n" + formatAttachmentsContextBlock([folder]);
    const { chat } = await f.service.createAndSend(f.request(api, text));
    await completeReply(f, chat.id);
    await vi.waitFor(() => expect(f.generateTitle).toHaveBeenCalledOnce());
    expect(f.generateTitle.mock.calls[0][0].userText).toBe("Explain this folder");
    f.titleResults[0].resolve(undefined);
    const { handoffText } = await f.service.promotePreview({
      chatId: chat.id, hostId: "host", directory: "/project", createWorktree: false, targetMode: "workspace-chat", targetAgent: "codex",
    });
    expect(handoffText).toContain("Explain this folder");
    expect(handoffText).not.toMatch(/private|elo_attachments/u);
    await f.service.closeAll();
  });

  it.each([codex, claude])("restores $provider native attachments on earlier pages and removes unknown context blocks", async (binding) => {
    const block = formatAttachmentsContextBlock([folder]);
    const f = fixture({ readNativeHistory: async (_record, { beforeCursor }) => beforeCursor ? {
      events: [
        { id: "native-user", kind: "user", text: "Read\n\n" + block + "\n（图片）" },
        { id: "native-missing", kind: "user", text: "Other\n\n" + block },
        { id: "native-truncated", kind: "user", text: "Long\n\n" + block.slice(0, -4) },
      ],
    } : { events: [{ id: "newest", kind: "user", text: block }], earlierCursor: "next" } });
    const { chat } = await f.service.createAndSend({ ...f.request(binding, "Read"), attachments: [folder] });
    const adapter = await f.adapterFor(chat.id);
    adapter.update({ kind: "native-session", nativeSessionId: "saved" });
    await completeReply(f, chat.id);
    await f.service.send({ chatId: chat.id, clientMessageId: "more", text: "", attachments: [folder] });
    await completeReply(f, chat.id, 2);
    await f.service.closeAll();
    const restart = new DailyChatService(f.deps);
    const { snapshot, earlierCursor } = await restart.snapshot({ chatId: chat.id });
    const { sampleEntries: _samples, ...summary } = folder;
    expect(snapshot.events).toEqual([{ id: "newest", kind: "user", text: "", attachments: [summary] }]);
    const earlier = await restart.snapshot({ chatId: chat.id, beforeCursor: earlierCursor });
    expect(earlier.snapshot.events).toEqual([
      { id: "native-user", kind: "user", text: "Read", attachments: [summary] },
      { id: "native-missing", kind: "user", text: "Other" },
      { id: "native-truncated", kind: "user", text: "Long" },
    ]);
    await restart.closeAll();
  });

  it("uses native scratch and permissions for Antigravity, local history on restart and no CLI title job", async () => {
    const readNativeHistory = vi.fn();
    const f = autoTitleFixture({ readNativeHistory });
    const { chat } = await f.service.createAndSend({ ...f.request(antigravity, "Read"), images, attachments: [photo] });
    await completeReply(f, chat.id);
    expect(f.createAdapter).toHaveBeenCalledWith("antigravity", expect.objectContaining({ permission: "read-only", scratchCwd: `/scratch/${chat.id}` }));
    expect(f.generateTitle).not.toHaveBeenCalled();
    await f.service.closeAll();
    const restart = new DailyChatService(f.deps);
    await restart.send({ chatId: chat.id, clientMessageId: "legacy", text: "Continue", permission: "approve-each" });
    await vi.waitFor(() => expect(f.createAdapter).toHaveBeenCalledTimes(2));
    const adapter = await f.adapterFor(chat.id);
    expect(adapter.sendTurn.mock.calls[0][0].history[0]).toMatchObject({ text: "Read", attachments: [photo] });
    adapter.update({ kind: "native-session", nativeSessionId: "agy-thread" });
    adapter.resolve();
    await status(restart, chat.id, "idle");
    await restart.closeAll();
    expect(f.store.records.get(chat.id)).toMatchObject({ nativeSessionId: "agy-thread", permission: "approve-each" });
    const resumed = new DailyChatService(f.deps);
    const events = (await resumed.snapshot({ chatId: chat.id })).snapshot.events;
    expect(events[0]).toMatchObject({ text: "Read", attachments: [photo] });
    expect(readNativeHistory).not.toHaveBeenCalled();
    await resumed.closeAll();
  });

  it("deduplicates native sends from the index, including a committed append followed by a failed metadata write", async () => {
    const directory = await mkdtemp(join(tmpdir(), "daily-chat-send-"));
    const store = new DailyChatStore(directory);
    const f = fixture({ store });
    try {
      const first = await f.service.createAndSend(f.request(codex));
      const chatId = first.chat.id;
      await completeReply(f, chatId);
      const read = vi.spyOn(store, "readTranscript");
      const find = vi.spyOn(store, "findTurn");
      const send = { chatId, clientMessageId: "second", text: "Second" };
      vi.spyOn(store, "updateRecord").mockRejectedValueOnce(new Error("metadata write failed"));
      await expect(f.service.send(send)).rejects.toThrow("metadata write failed");
      const retry = await f.service.send(send);
      expect(retry.turnId).not.toBe(first.turnId);
      expect((await f.service.send(send)).turnId).toBe(retry.turnId);
      expect(read).not.toHaveBeenCalled();
      expect(find).not.toHaveBeenCalled();
      expect(await store.findTurn(chatId, { clientMessageId: send.clientMessageId })).toEqual([
        expect.objectContaining({ kind: "user", turnId: retry.turnId }),
      ]);
      expect(f.adapters.get(chatId)?.sendTurn).toHaveBeenCalledOnce();
    } finally {
      await f.service.closeAll();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reads the latest 40 complete local turns across page boundaries and includes all retry attempts", async () => {
    const f = fixture();
    const { chat } = await f.service.createAndSend(f.request());
    await completeReply(f, chat.id);
    const history = Array.from({ length: 120 }, (_, i) => {
      const entry = { turnId: `t${i}`, clientMessageId: `m${i}`, attempt: 1, at: "" };
      return [
        { ...entry, kind: "user", text: "prior", state: "accepted" },
        { ...entry, kind: "turn-meta", state: "failed" },
        { ...entry, kind: "turn-meta", state: "accepted", attempt: 2 },
        { ...entry, kind: "assistant", state: "completed", events: [], attempt: 2 },
      ] satisfies DailyChatTranscriptEntry[];
    });
    await f.store.appendTranscript(chat.id, history.flat());
    f.store.readTranscript.mockClear();
    await f.service.send({ chatId: chat.id, clientMessageId: "next", text: "Continue" });
    const adapter = await f.adapterFor(chat.id, 2);
    expect(adapter.sendTurn.mock.calls[1][0].history).toEqual(history.slice(-40).flat());
    expect(f.store.readTranscript).toHaveBeenCalledTimes(3);
    expect(f.store.readTranscript.mock.calls.every(([, page]) => page?.limit === 80)).toBe(true);
    await f.service.closeAll();
  });

  it("accepts a legacy Antigravity tier and lets the family switch effort", async () => {
    const f = fixture();
    const choice = f.choices.find((item) => item.provider === "antigravity")!;
    choice.variants = { xhigh: "agy-model-xhigh", high: "agy-model-high" };
    choice.capabilities.supportedEfforts = ["high", "xhigh"];
    const binding = { kind: "cli", provider: "antigravity", accountId: "system", model: "agy-model" } as const;
    const { chat } = await f.service.createAndSend(f.request({ ...binding, model: "agy-model-xhigh", effort: "high" }));
    expect(chat.binding).toMatchObject({ ...binding, effort: "xhigh" });
    (await f.adapterFor(chat.id)).resolve();
    await status(f.service, chat.id, "idle");
    const next = await f.service.send({ chatId: chat.id, clientMessageId: "switch", text: "Continue", binding: { ...binding, effort: "high" } });
    expect(next.chat.binding).toMatchObject({ ...binding, effort: "high" });
  });

  it("returns models, persists acceptance before sending, and deduplicates concurrent and restarted drafts", async () => {
    const f = fixture();
    expect(await f.service.models({ refresh: true })).toEqual({ models: f.choices });
    expect(f.models).toHaveBeenCalledWith({ refresh: true });
    const req = f.request();
    const [first, duplicate] = await Promise.all([f.service.createAndSend(req), f.service.createAndSend(req)]);
    expect(duplicate).toEqual(first);
    expect(first.chat.status).toBe("working");
    expect(f.store.transcripts.get(first.chat.id)).toEqual([expect.objectContaining({
      draftId: req.draftId, clientMessageId: req.clientMessageId, turnId: first.turnId, state: "accepted",
    })]);
    expect(f.publishSummaryPatch).toHaveBeenCalledWith({ summaryVersion: first.summaryVersion, upsert: first.chat });
    await f.adapterFor(first.chat.id);
    expect(f.store.createRecord).toHaveBeenCalledOnce();
    expect(f.store.ensureScratch).not.toHaveBeenCalled();
    await f.service.closeAll();
    const restarted = new DailyChatService(f.deps);
    expect(await restarted.createAndSend(req)).toMatchObject({ chat: { id: first.chat.id }, turnId: first.turnId });
    await expect(restarted.createAndSend({ ...req, text: "Edited prompt on retry" })).rejects.toThrow("草稿内容已修改");
    expect(f.createAdapter).toHaveBeenCalledOnce();
    await restarted.closeAll();
  });

  it("validates message content, images, permission, target identity, effort and UUIDs", async () => {
    const f = fixture();
    const bad = f.request();
    await expect(f.service.createAndSend({ ...bad, text: " " })).rejects.toThrow("请输入");
    await expect(f.service.createAndSend({ ...bad, images: [{ name: "a", data: "!!!", mimeType: "image/png" }] })).rejects.toThrow("图片");
    await expect(f.service.createAndSend({ ...bad, permission: "invalid" as "read-only" })).rejects.toThrow("权限");
    await expect(f.service.createAndSend({ ...bad, binding: { ...api, endpointFingerprint: "different" } })).rejects.toThrow("不可用");
    await expect(f.service.createAndSend({ ...bad, binding: { ...codex, effort: "xhigh" } })).rejects.toThrow("推理强度");
    await expect(f.service.createAndSend({ ...bad, binding: claude, images: [{ name: "a", data: "AA==", mimeType: "image/png" }] })).rejects.toThrow("不支持图片");
    await expect(f.service.send({ chatId: "../outside", clientMessageId: "m", text: "x" })).rejects.toThrow("标识");
    expect(f.store.createRecord).not.toHaveBeenCalled();
    await f.service.closeAll();
  });

  it("starts a native chat with full access and replaces the adapter when permissions change", async () => {
    const f = fixture();
    const { chat } = await f.service.createAndSend({ ...f.request(codex), permission: "full" });
    expect(chat.permission).toBe("full");
    const first = await f.adapterFor(chat.id);
    expect(f.createAdapter).toHaveBeenLastCalledWith("codex", expect.objectContaining({ permission: "full" }));
    first.update({ kind: "native-session", nativeSessionId: "same-thread" });
    first.resolve();
    await status(f.service, chat.id, "idle");

    const followUp = { chatId: chat.id, clientMessageId: "next", text: "Continue" };
    await expect(f.service.send({ ...followUp, permission: "invalid" as "read-only" })).rejects.toThrow("权限");
    for (const permission of ["read-only", "full"] as const) {
      const previous = f.adapters.get(chat.id)!;
      const next = await f.service.send({ ...followUp, clientMessageId: permission, permission });
      expect(next.chat.permission).toBe(permission);
      await vi.waitFor(() => expect(f.adapters.get(chat.id)).not.toBe(previous), { interval: 5 });
      expect(previous.close).toHaveBeenCalledOnce();
      expect(f.createAdapter).toHaveBeenLastCalledWith("codex", expect.objectContaining({ permission, nativeSessionId: "same-thread" }));
      await completeReply(f, chat.id);
    }
    expect((await f.service.send(followUp)).chat.permission).toBe("full");
    await f.service.closeAll();
  });

  it("sends another turn once, forwards the prior transcript and sorts summaries by pin and recency", async () => {
    const f = fixture();
    const first = await f.service.createAndSend(f.request());
    const adapter = await f.adapterFor(first.chat.id);
    reply(adapter, "answer", "first answer");
    adapter.resolve();
    await status(f.service, first.chat.id, "idle");
    const second = await f.service.createAndSend(f.request());
    expect((await f.service.list()).chats.map((chat) => chat.id)).toEqual([second.chat.id, first.chat.id]);
    const sent = { chatId: first.chat.id, clientMessageId: "new", text: "Follow-up" };
    const [a, b] = await Promise.all([f.service.send(sent), f.service.send(sent)]);
    expect(a).toEqual(b);
    await f.adapterFor(first.chat.id, 2);
    expect(adapter.sendTurn.mock.calls[1][0]).toMatchObject({
      turnId: a.turnId, history: expect.arrayContaining([
        expect.objectContaining({ kind: "user", text: "Initial goal" }),
        expect.objectContaining({ kind: "assistant", events: [{ kind: "assistant", id: "answer", text: "first answer" }] }),
      ]),
    });
    expect((await f.service.list()).chats[0].id).toBe(first.chat.id);
    const rename = await f.service.rename({ chatId: first.chat.id, title: "  New title  " });
    const pin = await f.service.pin({ chatId: second.chat.id, pinned: true });
    expect(rename.chat.title).toBe("New title");
    expect(pin.chat.pinned).toBe(true);
    expect(pin.summaryVersion).toBeGreaterThan(rename.summaryVersion);
    expect((await f.service.list()).chats[0].id).toBe(second.chat.id);
    await f.service.closeAll();
  });

  it.each(["effort", "model"])("switches Codex %s while keeping the native thread", async (change) => {
    const f = fixture();
    const { chat } = await f.service.createAndSend({ ...f.request(codex), permission: "approve-each" });
    const original = await f.adapterFor(chat.id);
    original.update({ kind: "native-session", nativeSessionId: "original-thread" });
    original.update({ kind: "model", model: "old-reported-model" });
    original.resolve();
    await status(f.service, chat.id, "idle");

    const binding = {
      ...codex, model: change === "model" ? "other-codex-model" : codex.model, effort: change === "effort" ? "high" : "auto",
    } as const;
    if (change === "model") {
      const option = f.choices.find((choice) => choice.binding === codex)!;
      f.choices.push({ ...option, id: "other-codex", model: binding.model!, binding });
    }
    const followUp = { chatId: chat.id, clientMessageId: "switch", text: "Continue", binding };
    const next = await f.service.send(followUp);
    await vi.waitFor(() => expect(f.createAdapter).toHaveBeenCalledTimes(2), { interval: 5 });
    const replacement = await f.adapterFor(chat.id);
    expect(replacement).not.toBe(original);
    expect(original.close).toHaveBeenCalledOnce();
    expect(f.createAdapter).toHaveBeenLastCalledWith("codex", expect.objectContaining({
      binding, permission: "approve-each", nativeSessionId: "original-thread", scratchCwd: `/scratch/${chat.id}`,
    }));
    expect(replacement.sendTurn).toHaveBeenCalledWith(expect.objectContaining({ turnId: next.turnId, history: [] }), expect.any(Function));
    expect(next.chat).toMatchObject({ driver: "codex", binding, status: "working" });
    expect(f.publishSummaryPatch).toHaveBeenCalledWith({ summaryVersion: next.summaryVersion, upsert: next.chat });
    expect((await f.service.snapshot({ chatId: chat.id })).snapshot.model).toBe(binding.model);

    replacement.resolve();
    await status(f.service, chat.id, "idle");
    const modelQueries = f.models.mock.calls.length;
    await f.service.send({ ...followUp, clientMessageId: "same-binding", binding: { ...binding } });
    expect(await f.adapterFor(chat.id, 2)).toBe(replacement);
    expect(f.models).toHaveBeenCalledTimes(modelQueries);
    expect(f.createAdapter).toHaveBeenCalledTimes(2);
    await f.service.closeAll();
  });

  it.each([localBindings[0], api])("switches from Codex to $kind $provider with the local transcript", async (binding) => {
    const f = fixture();
    const first = await f.service.createAndSend(f.request(codex));
    const chatId = first.chat.id;
    const original = await f.adapterFor(chatId);
    original.update({ kind: "native-session", nativeSessionId: "original-thread" });
    reply(original, "answer", "First reply");
    original.resolve();
    await status(f.service, chatId, "idle");
    const exit = gate<void>();
    original.close.mockImplementationOnce(() => exit.promise);

    const next = await f.service.send({ chatId, clientMessageId: "switch", text: "Continue", binding });
    const driver = binding.kind === "api" ? "api" : binding.provider;
    const savedBinding = binding.kind === "cli" ? { ...binding, effort: "auto" } : binding;
    expect(next.chat).toMatchObject({ id: chatId, driver, binding: savedBinding });
    expect(f.publishSummaryPatch).toHaveBeenCalledWith({ summaryVersion: next.summaryVersion, upsert: next.chat });
    expect((await f.service.list()).chats).toEqual([next.chat]);
    expect(f.store.records.get(chatId)?.nativeSessionId).toBeUndefined();
    expect(original.close).toHaveBeenCalledOnce();
    expect(f.createAdapter).toHaveBeenCalledOnce();

    exit.resolve();
    await vi.waitFor(() => expect(f.createAdapter).toHaveBeenCalledTimes(2), { interval: 5 });
    const replacement = await f.adapterFor(chatId);
    expect(f.createAdapter).toHaveBeenLastCalledWith(driver, expect.objectContaining({ binding: savedBinding, nativeSessionId: undefined }));
    expect(replacement.sendTurn.mock.calls[0][0]).toMatchObject({
      turnId: next.turnId, history: await f.store.findTurn(chatId, { turnId: first.turnId }),
    });
    await f.service.closeAll();
  });

  it("keeps the old adapter out of service when closing it fails during a switch", async () => {
    const f = fixture();
    const { chat } = await f.service.createAndSend(f.request(codex));
    const original = await f.adapterFor(chat.id);
    original.resolve();
    await status(f.service, chat.id, "idle");
    const exit = gate<void>();
    original.close.mockImplementationOnce(async () => {
      await exit.promise;
      throw new Error("Adapter failed to close");
    });

    const next = await f.service.send({ chatId: chat.id, clientMessageId: "switch", text: "Continue", binding: api });
    expect((await f.service.list()).chats).toEqual([next.chat]);
    exit.resolve();
    await status(f.service, chat.id, "error");
    expect(f.createAdapter).toHaveBeenCalledOnce();

    await f.service.recover({ chatId: chat.id, turnId: next.turnId, action: "retry" });
    await vi.waitFor(() => expect(f.createAdapter).toHaveBeenCalledTimes(2), { interval: 5 });
    const replacement = await f.adapterFor(chat.id);
    expect(original.close).toHaveBeenCalledTimes(2);
    expect(original.sendTurn).toHaveBeenCalledOnce();
    expect(replacement.sendTurn.mock.calls[0][0]).toMatchObject({ turnId: next.turnId, attempt: 2 });
    await f.service.closeAll();
  });

  it.each([
    { source: codex, target: { ...codex, accountId: "team" } },
    { source: codex, target: claude },
    { source: api, target: codex },
  ])("starts a new native thread when switching from $source.provider to $target.provider", async ({ source, target }) => {
    const f = fixture();
    if (target.accountId === "team") {
      const option = f.choices.find(({ binding }) => binding === codex)!;
      f.choices.push({ ...option, id: "codex:team", binding: target });
    }
    const first = await f.service.createAndSend(f.request(source));
    const chatId = first.chat.id;
    const original = await f.adapterFor(chatId);
    if (source.kind === "cli") original.update({ kind: "native-session", nativeSessionId: "original-thread" });
    original.resolve();
    await status(f.service, chatId, "idle");

    const next = await f.service.send({ chatId, clientMessageId: "switch", text: "Continue", binding: target });
    await vi.waitFor(() => expect(f.createAdapter).toHaveBeenCalledTimes(2), { interval: 5 });
    const replacement = await f.adapterFor(chatId);
    expect(original.close).toHaveBeenCalledOnce();
    expect(next.chat).toMatchObject({ driver: target.provider, permission: "read-only" });
    const [, record] = f.createAdapter.mock.lastCall!;
    expect(record.binding).toMatchObject(target);
    expect(record.nativeSessionId).toBeUndefined();
    expect(replacement.sendTurn.mock.calls[0][0].history).toEqual(await f.store.findTurn(chatId, { turnId: first.turnId }));
    await f.service.closeAll();
  });

  it("rejects unusable send bindings before changing the conversation", async () => {
    const f = fixture();
    const { chat } = await f.service.createAndSend(f.request(codex));
    const original = await f.adapterFor(chat.id);
    original.update({ kind: "native-session", nativeSessionId: "original-thread" });
    original.resolve();
    await status(f.service, chat.id, "idle");
    const record = await f.store.getRecord(chat.id);
    const transcript = await f.store.readTranscript(chat.id);
    const summary = await f.service.list();
    const request = { chatId: chat.id, clientMessageId: "switch", text: "Continue" };
    await expect(f.service.send({ ...request, binding: { ...codex, accountId: "" } })).rejects.toThrow("绑定无效");
    await expect(f.service.send({ ...request, binding: { ...api, endpointHost: "other.example.com" } })).rejects.toThrow("不可用");
    await expect(f.service.send({ ...request, binding: { ...codex, effort: "xhigh" } })).rejects.toThrow("推理强度");
    await expect(f.service.send({ ...request, binding: claude, images: [{ name: "a", data: "AA==", mimeType: "image/png" }] }))
      .rejects.toThrow("不支持图片");
    expect(await f.store.getRecord(chat.id)).toEqual(record);
    expect(await f.store.readTranscript(chat.id)).toEqual(transcript);
    expect(await f.service.list()).toEqual(summary);
    expect(original.close).not.toHaveBeenCalled();
    expect(f.createAdapter).toHaveBeenCalledOnce();
    await f.service.closeAll();
  });

  it("coalesces streaming rows and removals with sequential versions and no summary token updates", async () => {
    const f = fixture({ patchIntervalMs: 35 });
    const { chat } = await f.service.createAndSend(f.request());
    const adapter = await f.adapterFor(chat.id);
    await vi.waitFor(() => expect(f.publishSnapshotPatch).toHaveBeenCalledTimes(1), { interval: 5 });
    const baseline = f.publishSummaryPatch.mock.calls.length;
    reply(adapter, "answer", "hel");
    reply(adapter, "answer", "hello");
    adapter.update({ kind: "model", model: "streamed-model" });
    expect(f.publishSnapshotPatch).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(f.publishSnapshotPatch).toHaveBeenCalledTimes(2), { interval: 5 });
    expect(f.publishSnapshotPatch.mock.calls[1][0]).toMatchObject({
      snapshotVersion: 2, head: { model: "streamed-model", status: "working" },
      upsert: [{ kind: "assistant", id: "answer", text: "hello" }],
    });
    adapter.update({ kind: "events", upsert: [], remove: ["answer"] });
    await vi.waitFor(() => expect(f.publishSnapshotPatch).toHaveBeenCalledTimes(3), { interval: 5 });
    expect(f.publishSnapshotPatch.mock.calls[2][0]).toMatchObject({ snapshotVersion: 3, remove: ["answer"] });
    expect(f.publishSummaryPatch).toHaveBeenCalledTimes(baseline);
    await f.service.closeAll();
  });

  it("returns only the version and reply watermark for a matching settled latest page", async () => {
    const f = fixture({ patchIntervalMs: 60_000 });
    try {
      const { chat } = await f.service.createAndSend(f.request());
      const adapter = await f.adapterFor(chat.id);
      reply(adapter, "answer", "done");
      adapter.resolve();
      await status(f.service, chat.id, "idle");
      const request = { chatId: chat.id, limit: 1, includeImages: true };
      const first = await f.service.snapshot(request);
      const conditional = { ...request, sinceVersion: first.snapshotVersion };
      await f.service.markRead({ chatId: chat.id, readReplySeq: 1 });
      f.store.readTranscript.mockClear();
      expect(await f.service.snapshot(conditional)).toEqual({
        unchanged: true, chatId: chat.id, snapshotVersion: first.snapshotVersion, lastReplySeq: 1,
      });
      expect(f.store.readTranscript).not.toHaveBeenCalled();
      expect(await f.service.snapshot({ ...conditional, beforeCursor: first.earlierCursor })).toHaveProperty("snapshot");
      expect(await f.service.snapshot({ ...conditional, limit: 2 })).toHaveProperty("snapshot");
      expect(await f.service.snapshot({ ...conditional, includeImages: false })).toHaveProperty("snapshot");
      expect(await f.service.snapshot({ ...conditional, sinceVersion: first.snapshotVersion + 1 })).toEqual(first);
      await f.store.updateRecord(chat.id, { binding: { ...api, model: "updated-model" }, lastReplySeq: 2 });
      expect(await f.service.snapshot(conditional)).toMatchObject({
        lastReplySeq: 2, snapshot: { model: "updated-model" },
      });
      expect(await f.service.snapshot(conditional)).toHaveProperty("snapshot");
    } finally {
      await f.service.closeAll();
    }
  });

  it("publishes the active clock, V2 prompt, plan, diff and rich rows and clears live fields on completion", async () => {
    let now = 10_000;
    const f = fixture({ now: () => new Date(now) });
    try {
      const { chat, turnId } = await f.service.createAndSend(f.request(codex));
      const adapter = await f.adapterFor(chat.id);
      const at = new Date(now).toISOString();
      const plan = [{ title: "Test", status: "in_progress" as const }];
      const turnDiff = { turnId: "native", revision: 1, unifiedDiff: "+x", updatedAt: at };
      const event: ChatEvent = {
        id: "tool", kind: "tool", text: "{}", at, startedAt: 1, endedAt: 2, turnId: "native",
        toolKind: "edit", toolStatus: "completed", approvalReceipt: { title: "Write", answer: "Yes" },
        artifacts: [{ id: "a", revision: "2", title: "Report", kind: "text", mimeType: "text/plain" }],
      };
      adapter.update({ kind: "events", upsert: [event], plan, turnDiff });
      const interaction = { id: "p", title: "Proceed?", revision: 1, kind: "permission" as const,
        source: { agent: "codex", transport: "codex" as const }, decisions: [] };
      const prompt = { id: "p", title: "Proceed?", kind: "permission" as const, options: [], interaction };
      now += 200;
      adapter.update({ kind: "prompt", prompt });
      const read = async () => (await f.service.snapshot({ chatId: chat.id, includeImages: true })).snapshot;
      expect(await read()).toMatchObject({
        status: "waiting", pendingPromptCount: 1, plan, prompt, turnDiff, events: expect.arrayContaining([event]),
        activeTurn: { id: "native", userEventId: `user:${turnId}`, startedAt: 10_000, waitingSince: now },
      });
      adapter.update({ kind: "events", upsert: [], plan: undefined });
      expect((await read()).plan).toBeUndefined();
      expect((await read()).turnDiff).toEqual(turnDiff);
      now += 500;
      adapter.update({ kind: "prompt" });
      expect((await read()).activeTurn).toEqual({ id: "native", userEventId: `user:${turnId}`, startedAt: 10_000, waitedMs: 500 });
      adapter.resolve();
      await status(f.service, chat.id, "idle");
      const settled = await read();
      expect(settled.activeTurn).toBeUndefined();
      expect(settled.turnDiff).toBeUndefined();
      expect(settled.lastTurn).toEqual({ status: "done", endedAt: new Date(now).toISOString() });
      expect(settled.events).toContainEqual(event);
    } finally { await f.service.closeAll(); }
  });

  it("returns live rows and prompts with a matching version and refreshes recovery after dismiss", async () => {
    const f = fixture({ patchIntervalMs: 60_000 });
    try {
      const { chat, turnId } = await f.service.createAndSend(f.request(codex));
      const adapter = await f.adapterFor(chat.id);
      const request = { chatId: chat.id };
      const first = await f.service.snapshot(request);
      expect(await f.service.snapshot({ ...request, sinceVersion: first.snapshotVersion })).toHaveProperty("snapshot");
      const prompt = { id: "permit", kind: "permission" as const, title: "Proceed?", options: [{ id: "allow", label: "Allow" }] };
      adapter.update({ kind: "prompt", prompt });
      reply(adapter, "pending", "updated live text");
      expect(await f.service.snapshot({ ...request, sinceVersion: first.snapshotVersion })).toMatchObject({
        activeTurnId: turnId, snapshot: { prompt, events: expect.arrayContaining([{ id: "pending", kind: "assistant", text: "updated live text" }]) },
      });
      adapter.resolve({ state: "failed", error: "retry me" });
      await status(f.service, chat.id, "error");
      const failed = await f.service.snapshot(request);
      expect(failed.recoveryTurnId).toBe(turnId);
      await f.service.recover({ ...request, turnId, action: "dismiss" });
      const dismissed = await f.service.snapshot({ ...request, sinceVersion: failed.snapshotVersion });
      expect(dismissed).toHaveProperty("snapshot");
      expect(dismissed).not.toHaveProperty("recoveryTurnId", turnId);
    } finally {
      await f.service.closeAll();
    }
  });

  it("omits only excluded inline attachments up to the limit while preserving native image mode", async () => {
    const readNativeHistory = vi.fn<NonNullable<DailyChatServiceDependencies["readNativeHistory"]>>(async () => ({
      events: [{ id: "native-only", kind: "assistant", text: "native history" }],
    }));
    const f = fixture({ readNativeHistory });
    const image = { name: "photo.png", data: "AA==", mimeType: "image/png" };
    const { chat, turnId } = await f.service.createAndSend({ ...f.request(codex), images: [image] });
    let restart: DailyChatService | undefined;
    try {
      const adapter = await f.adapterFor(chat.id);
      adapter.update({ kind: "native-session", nativeSessionId: "image-chat" });
      adapter.resolve();
      await status(f.service, chat.id, "idle");
      const second = await f.service.send({ chatId: chat.id, clientMessageId: "another-image", text: "Another", images: [image] });
      await f.adapterFor(chat.id, 2);
      adapter.resolve();
      await status(f.service, chat.id, "idle");
      await f.service.closeAll();
      restart = new DailyChatService(f.deps);

      const request = { chatId: chat.id, includeImages: true };
      const firstId = `user:${turnId}`;
      const secondId = `user:${second.turnId}`;
      const shown = await restart.snapshot(request);
      expect(shown.imagesByEvent).toEqual({ [firstId]: [image], [secondId]: [image] });
      const filtered = await restart.snapshot({ ...request,
        excludeImageEventIds: [firstId, ...Array.from({ length: 499 }, (_, i) => `unused-${i}`), secondId],
      });
      expect(filtered.imagesByEvent).toEqual({ [secondId]: [image] });
      expect(filtered.snapshot).toEqual(shown.snapshot);
      expect(readNativeHistory).not.toHaveBeenCalled();
      const native = await restart.snapshot({ chatId: chat.id, excludeImageEventIds: [firstId] });
      expect(native.imagesByEvent).toBeUndefined();
      expect(native.snapshot.events).toMatchObject([{ id: "native-only" }]);
      const changedNative = { id: "new-native", kind: "assistant" as const, text: "independent update" };
      readNativeHistory.mockResolvedValueOnce({ events: [changedNative] });
      expect(await restart.snapshot({ chatId: chat.id, sinceVersion: native.snapshotVersion })).toMatchObject({
        snapshot: { events: [changedNative] },
      });
    } finally {
      await restart?.closeAll();
      await f.service.closeAll();
    }
  });

  it("advances the read watermark monotonically and caps it at the latest completed reply", async () => {
    const f = fixture();
    const { chat } = await f.service.createAndSend(f.request());
    const adapter = await f.adapterFor(chat.id);
    reply(adapter, "a", "one");
    adapter.resolve();
    await status(f.service, chat.id, "idle");
    const first = await f.service.markRead({ chatId: chat.id, readReplySeq: 100 });
    expect(first.chat).toMatchObject({ lastReplySeq: 1, readReplySeq: 1, unread: false });
    const stale = await f.service.markRead({ chatId: chat.id, readReplySeq: 0 });
    expect(stale).toEqual(first);
    await f.service.send({ chatId: chat.id, clientMessageId: "b", text: "another" });
    await f.adapterFor(chat.id, 2);
    reply(adapter, "answer2", "two");
    adapter.resolve();
    await status(f.service, chat.id, "idle");
    expect((await f.service.markRead({ chatId: chat.id, readReplySeq: 1 })).chat).toMatchObject({
      lastReplySeq: 2, readReplySeq: 1, unread: true,
    });
    await f.service.closeAll();
  });

  it("validates a framed V2 answer before delivering it to the current Daily Chat prompt", async () => {
    const f = fixture();
    const { chat } = await f.service.createAndSend(f.request(codex));
    const adapter = await f.adapterFor(chat.id);
    const prompt = { id: "p", title: "Approve?", kind: "permission" as const, options: [{ id: "allow", label: "Allow" }] };
    adapter.update({ kind: "prompt", prompt });
    const answer = (structured: unknown) => f.service.answer({
      chatId: chat.id, promptId: prompt.id,
      answer: { optionIds: ["elo:interaction:v2"], text: JSON.stringify({ structured }) },
    });
    await expect(answer({ kind: "permission" })).rejects.toThrow("无效");
    expect(adapter.answerPrompt).not.toHaveBeenCalled();
    const structured = { kind: "permission", decisionId: "allow" };
    await answer(structured);
    expect(adapter.answerPrompt).toHaveBeenCalledExactlyOnceWith(prompt.id, { structured });
    await f.service.closeAll();
  });

  it("observes and answers prompts, preserving a new question and allowing only the current turn to stop", async () => {
    const f = fixture();
    const { chat, turnId } = await f.service.createAndSend(f.request(codex));
    const adapter = await f.adapterFor(chat.id);
    const prompt = { id: "permission", title: "Approve?", kind: "permission" as const, options: [{ id: "allow", label: "Allow" }] };
    const question = { ...prompt, id: "question", kind: "question" as const };
    adapter.update({ kind: "prompt", prompt });
    expect((await f.service.list()).chats[0]).toMatchObject({ status: "waiting", hasPendingPrompt: true });
    expect((await f.service.snapshot({ chatId: chat.id })).snapshot.prompt).toEqual(prompt);
    adapter.answerPrompt.mockImplementationOnce(async () => { adapter.update({ kind: "prompt", prompt: question }); });
    await f.service.answer({ chatId: chat.id, promptId: prompt.id, answer: { optionIds: ["allow"] } });
    expect(adapter.answerPrompt).toHaveBeenCalledWith(prompt.id, { optionIds: ["allow"] });
    expect((await f.service.snapshot({ chatId: chat.id })).snapshot.prompt).toEqual(question);
    await expect(f.service.answer({ chatId: chat.id, promptId: prompt.id, answer: {} })).rejects.toThrow("已结束");
    await f.service.answer({ chatId: chat.id, promptId: question.id, answer: { text: "yes" } });
    expect((await f.service.list()).chats[0]).toMatchObject({ status: "working", hasPendingPrompt: false });
    await f.service.stop({ chatId: chat.id, turnId: "old" });
    expect(adapter.stopTurn).not.toHaveBeenCalled();
    await f.service.stop({ chatId: chat.id, turnId });
    expect(adapter.stopTurn).toHaveBeenCalledExactlyOnceWith(turnId);
    await status(f.service, chat.id, "stopped");
    expect((await f.service.snapshot({ chatId: chat.id })).recoveryTurnId).toBeUndefined();
    await f.service.closeAll();
  });

  it("reads bound native history first after restart and falls back to the local mirror", async () => {
    const native: ChatEvent = { id: "native-reply", kind: "assistant", text: "original native" };
    const nativeEarlier: ChatEvent = { id: "native-user", kind: "user", text: "original goal" };
    const readNativeHistory = vi.fn<NonNullable<DailyChatServiceDependencies["readNativeHistory"]>>(async (_record, { beforeCursor }) =>
      beforeCursor ? { events: [nativeEarlier] } : { events: [native], earlierCursor: "native-cursor", model: "original model" });
    const f = fixture({ readNativeHistory });
    const { chat } = await f.service.createAndSend(f.request(codex));
    const adapter = await f.adapterFor(chat.id);
    adapter.update({ kind: "native-session", nativeSessionId: "thread" });
    reply(adapter, "mirror", "local mirror");
    adapter.resolve();
    await status(f.service, chat.id, "idle");
    await f.service.closeAll();
    const restart = new DailyChatService(f.deps);
    const snapshot = await restart.snapshot({ chatId: chat.id, limit: 1 });
    expect(snapshot.snapshot).toMatchObject({ events: [native], model: "original model", hasEarlier: true });
    expect(readNativeHistory).toHaveBeenCalledWith(expect.objectContaining({
      binding: expect.objectContaining({ accountId: "system" }), nativeSessionId: "thread",
    }), { beforeCursor: undefined, limit: 1 });
    const earlier = await restart.snapshot({ chatId: chat.id, beforeCursor: snapshot.earlierCursor });
    expect(earlier).toMatchObject({ snapshotVersion: snapshot.snapshotVersion, snapshot: { events: [nativeEarlier], hasEarlier: false } });
    readNativeHistory.mockImplementationOnce(() => { throw new Error("native file removed"); });
    const mirror = await restart.snapshot({ chatId: chat.id, limit: 1 });
    expect(mirror.snapshot.events).toEqual([{ kind: "assistant", id: "mirror", text: "local mirror" }]);
    const user = await restart.snapshot({ chatId: chat.id, beforeCursor: mirror.earlierCursor, limit: 2 });
    expect(user.snapshot.events[0]).toMatchObject({ kind: "user", text: "Initial goal" });
    expect(user.snapshotVersion).toBe(mirror.snapshotVersion);
    await restart.closeAll();
  });

  it("allows a send during a slow native history read and uses the newer live transcript", async () => {
    const history = gate<{ events: ChatEvent[] }>();
    const readNativeHistory = vi.fn(() => history.promise);
    const f = fixture({ readNativeHistory });
    f.store.records.set(pageRecord, {
      id: pageRecord, driver: "codex", binding: codex, draftId: "original", title: "Original", pinned: false,
      createdAt: "", updatedAt: "", lastReplySeq: 0, readReplySeq: 0, nativeSessionId: "bound-thread",
    });
    const snapshot = f.service.snapshot({ chatId: pageRecord });
    await vi.waitFor(() => expect(readNativeHistory).toHaveBeenCalledOnce(), { interval: 5 });
    await f.service.send({ chatId: pageRecord, clientMessageId: "next", text: "follow-up" });
    const adapter = await f.adapterFor(pageRecord);
    reply(adapter, "live", "current reply");
    history.resolve({ events: [{ kind: "assistant", id: "old", text: "outdated read" }] });
    expect((await snapshot).snapshot.events).toEqual([
      expect.objectContaining({ kind: "user", text: "follow-up" }),
      { kind: "assistant", id: "live", text: "current reply" },
    ]);
    await f.service.closeAll();
  });

  it("retries an interrupted turn once with the original user entry and dismisses a later failure", async () => {
    const f = fixture();
    f.store.records.set(pageRecord, { id: pageRecord, driver: "api", binding: api, draftId: "original", title: "Original", pinned: false,
      createdAt: "", updatedAt: "", lastReplySeq: 0, readReplySeq: 0 });
    f.store.transcripts.set(pageRecord, [{ kind: "user", state: "accepted", text: "source", turnId: "interrupted",
      clientMessageId: "original-message", draftId: "original", at: "", attempt: 1 }]);
    expect((await f.service.snapshot({ chatId: pageRecord })).recoveryTurnId).toBe("interrupted");
    expect(f.createAdapter).not.toHaveBeenCalled();
    const retry = { chatId: pageRecord, turnId: "interrupted", action: "retry" as const };
    await Promise.all([f.service.recover(retry), f.service.recover(retry)]);
    const adapter = await f.adapterFor(pageRecord);
    expect(adapter.sendTurn.mock.calls[0][0]).toMatchObject({
      turnId: retry.turnId, clientMessageId: "original-message", attempt: 2, text: "source", history: [],
    });
    adapter.resolve({ state: "failed", error: "service unavailable" });
    await status(f.service, pageRecord, "error");
    const duplicate = await f.service.recover(retry);
    expect(duplicate.turnId).toBe(retry.turnId);
    expect(adapter.sendTurn).toHaveBeenCalledOnce();
    await f.service.recover({ ...retry, action: "dismiss" });
    await f.service.recover({ ...retry, action: "dismiss" });
    const entries = f.store.transcripts.get(pageRecord)!;
    expect(entries.filter(({ kind }) => kind === "user")).toHaveLength(1);
    expect(entries.filter((entry) => entry.kind === "turn-meta" && entry.dismissed)).toHaveLength(1);
    expect((await f.service.snapshot({ chatId: pageRecord })).recoveryTurnId).toBeUndefined();
    await f.service.closeAll();
  });

  it("publishes a deletion tombstone, ignores late updates, and waits before removing storage", async () => {
    const f = fixture();
    const { chat } = await f.service.createAndSend(f.request(codex));
    const adapter = await f.adapterFor(chat.id);
    const exit = gate<void>();
    adapter.close.mockImplementationOnce(() => exit.promise);
    const deleting = f.service.delete({ chatId: chat.id.toUpperCase() });
    await vi.waitFor(() => expect(adapter.close).toHaveBeenCalledOnce(), { interval: 5 });
    expect(f.store.tombstones.has(chat.id)).toBe(true);
    expect(f.store.transcripts.has(chat.id)).toBe(true);
    expect((await f.service.list()).chats).toEqual([]);
    const summaries = f.publishSummaryPatch.mock.calls.length;
    const snapshots = f.publishSnapshotPatch.mock.calls.length;
    reply(adapter, "late", "ignore me");
    adapter.update({ kind: "native-session", nativeSessionId: "late" });
    adapter.resolve();
    exit.resolve();
    const [deleted, repeated] = await Promise.all([deleting, f.service.delete({ chatId: chat.id })]);
    expect(deleted).toEqual(repeated);
    expect(f.store.transcripts.has(chat.id)).toBe(false);
    expect(f.store.updateRecord).not.toHaveBeenCalledWith(chat.id, { nativeSessionId: "late" });
    await expect(f.service.snapshot({ chatId: chat.id })).rejects.toThrow("找不到");
    expect(f.publishSummaryPatch).toHaveBeenCalledTimes(summaries);
    expect(f.publishSnapshotPatch).toHaveBeenCalledTimes(snapshots);
    await f.service.closeAll();
  });

  it("reclaims the least recently active idle native slot before starting a new process", async () => {
    const f = fixture({ maxActiveNativeProcesses: 2 });
    const first = await f.service.createAndSend(f.request(claude));
    const original = await f.adapterFor(first.chat.id);
    original.resolve();
    await status(f.service, first.chat.id, "idle");
    const second = await f.service.createAndSend(f.request(codex));
    const newer = await f.adapterFor(second.chat.id);
    newer.resolve();
    await status(f.service, second.chat.id, "idle");
    const exit = gate<void>();
    original.close.mockImplementationOnce(() => exit.promise);
    const third = await f.service.createAndSend(f.request(codex));
    await vi.waitFor(() => expect(original.close).toHaveBeenCalledOnce(), { interval: 5 });
    expect(newer.close).not.toHaveBeenCalled();
    expect(f.adapters.has(third.chat.id)).toBe(false);
    exit.resolve();
    await f.adapterFor(third.chat.id);
    expect(f.store.ensureScratch).toHaveBeenCalledTimes(3);
    await f.service.closeAll();
  });

  it("queues capacity without stopping busy Agents and cancels a queued send before scratch creation", async () => {
    const f = fixture({ maxActiveNativeProcesses: 1 });
    const first = await f.service.createAndSend(f.request(codex));
    const running = await f.adapterFor(first.chat.id);
    const second = await f.service.createAndSend(f.request(claude));
    await f.service.stop({ chatId: second.chat.id, turnId: second.turnId });
    await status(f.service, second.chat.id, "stopped");
    expect(running.close).not.toHaveBeenCalled();
    expect(f.store.ensureScratch).not.toHaveBeenCalledWith(second.chat.id);
    await f.service.closeAll();
  });

  it.each(localBindings)("runs $kind $provider with local history outside the native process limit", async (binding) => {
    const readNativeHistory = vi.fn(async () => ({ events: [] }));
    const f = fixture({ maxActiveNativeProcesses: 1, idleStopMinutes: 0.0005, readNativeHistory });
    const native = await f.service.createAndSend(f.request(codex));
    const nativeAdapter = await f.adapterFor(native.chat.id);
    const { chat, turnId } = await f.service.createAndSend(f.request(binding, "Context"));
    const adapter = await f.adapterFor(chat.id);
    expect(f.createAdapter).toHaveBeenLastCalledWith(binding.kind === "api" ? "api" : binding.provider,
      expect.objectContaining({ id: chat.id, binding: expect.objectContaining(binding) }));
    adapter.update({ kind: "native-session", nativeSessionId: "ignored" });
    reply(adapter, "local-answer", "Local answer");
    adapter.resolve();
    await status(f.service, chat.id, "idle");
    expect(f.store.ensureScratch.mock.calls).toEqual([[native.chat.id]]);
    expect(f.store.records.get(chat.id)?.nativeSessionId).toBeUndefined();

    nativeAdapter.resolve();
    await vi.waitFor(() => expect(nativeAdapter.close).toHaveBeenCalledOnce(), { interval: 5 });
    expect(adapter.close).not.toHaveBeenCalled();
    const next = await f.service.send({ chatId: chat.id, clientMessageId: "follow-up", text: "More" });
    await f.adapterFor(chat.id, 2);
    const second = adapter.sendTurn.mock.calls[1][0];
    expect(second.history).toEqual(expect.arrayContaining([
      expect.objectContaining({ turnId, kind: "user", text: "Context" }),
      expect.objectContaining({ turnId, kind: "assistant", events: [expect.objectContaining({ text: "Local answer" })] }),
    ]));
    expect(second.history.every((entry) => entry.turnId !== next.turnId)).toBe(true);
    expect(f.store.readTranscript).toHaveBeenCalledWith(chat.id, expect.objectContaining({ limit: 80 }));
    adapter.resolve();
    await status(f.service, chat.id, "idle");
    await f.service.closeAll();

    await f.store.updateRecord(chat.id, { nativeSessionId: "stale-id" });
    const restarted = new DailyChatService(f.deps);
    expect((await restarted.snapshot({ chatId: chat.id })).snapshot.events).toContainEqual(expect.objectContaining({ text: "Local answer" }));
    expect(readNativeHistory).not.toHaveBeenCalled();
    await restarted.closeAll();
  });

  it("stops idle native Agents and waits for active shutdown before marking the turn interrupted", async () => {
    const f = fixture({ idleStopMinutes: 0.0005 });
    const { chat } = await f.service.createAndSend(f.request(codex));
    const adapter = await f.adapterFor(chat.id);
    adapter.update({ kind: "native-session", nativeSessionId: "original-thread" });
    adapter.resolve();
    await vi.waitFor(() => expect(adapter.close).toHaveBeenCalledOnce(), { interval: 5 });
    const next = await f.service.send({ chatId: chat.id, clientMessageId: "next", text: "resume" });
    await vi.waitFor(() => expect(f.createAdapter).toHaveBeenCalledTimes(2), { interval: 5 });
    const replacement = await f.adapterFor(chat.id);
    expect(f.createAdapter.mock.calls[1][1].nativeSessionId).toBe("original-thread");
    const exit = gate<void>();
    replacement.close.mockImplementationOnce(async () => { await exit.promise; replacement.resolve({ state: "interrupted" }); });
    const done = vi.fn();
    const shuttingDown = f.service.closeAll().then(done);
    await vi.waitFor(() => expect(replacement.close).toHaveBeenCalledOnce(), { interval: 5 });
    expect(done).not.toHaveBeenCalled();
    exit.resolve();
    await shuttingDown;
    expect((await f.service.snapshot({ chatId: chat.id })).recoveryTurnId).toBe(next.turnId);
    await expect(f.service.createAndSend(f.request())).rejects.toThrow("退出");
  });

  it("previews the durable mirror and publishes a promotion summary only after confirmed delivery", async () => {
    const f = fixture();
    const images = [{ name: "private-image", mimeType: "image/png", data: "AA==" }];
    const { chat } = await f.service.createAndSend({ ...f.request(), images });
    const adapter = await f.adapterFor(chat.id);
    expect(adapter.sendTurn.mock.calls[0][0].images).toEqual(images);
    expect((await f.service.snapshot({ chatId: chat.id })).snapshot.events[0].text).toContain("附图 1 张");
    const req = { chatId: chat.id, hostId: "ssh", directory: "/project", createWorktree: true,
      targetMode: "workspace-chat" as const, targetAgent: "codex" as const };
    const preview = await f.service.promotePreview(req);
    expect(preview.handoffText).toContain("> Initial goal");
    expect(preview.handoffText).not.toMatch(/附图|private-image|AA==/u);
    const target = { kind: "workspace-chat" as const, targetId: "failed", hostId: "ssh", cwd: "/project", createdAt: "" };
    f.promoteDeps.startWorkspaceChat.mockResolvedValueOnce({ handoffSent: false, target, sendError: "send failed" });
    const previous = (await f.service.list()).summaryVersion;
    const execute = { ...req, handoffText: preview.handoffText };
    expect(await f.service.promoteExecute(execute)).toEqual({ handoffSent: false, target, sendError: "send failed" });
    expect((await f.service.list()).summaryVersion).toBe(previous);
    const success = await f.service.promoteExecute(execute);
    expect(success).toMatchObject({ handoffSent: true, chat: { promotedTargets: [expect.objectContaining({ targetId: "target" })] } });
    expect((await f.service.list()).summaryVersion).toBeGreaterThan(previous);
    await f.service.closeAll();
  });

  describe("automatic titles", () => {
    it.each(["Current workspace context", "Workspace context"])("keeps %s out of titles and bubbles but available to the model", async (header) => {
      const f = autoTitleFixture();
      const context = `[${header}: 本机 / ${"超长项目".repeat(20)} [dev] (branch: main)]\n\n`;
      const prompt = "  只回复 QA-OK，不要用工具。\n第二行";
      const { chat } = await f.service.createAndSend(f.request(api, context + prompt));
      expect(chat.title).toBe("只回复 QA-OK，不要用工具。");
      const chatId = chat.id;
      const adapter = await f.adapterFor(chatId);
      expect(adapter.sendTurn.mock.calls[0][0].text).toBe(context + prompt);
      expect(f.store.transcripts.get(chatId)?.[0]).toMatchObject({ text: prompt, workspaceContext: context });
      expect((await f.service.snapshot({ chatId })).snapshot.events[0].text).toBe(prompt);
      await completeReply(f, chatId);
      await vi.waitFor(() => expect(f.generateTitle).toHaveBeenCalledWith(
        expect.objectContaining({ userText: prompt.trim() }), api, expect.any(AbortSignal),
      ));
      f.titleResults[0].resolve(undefined);
      await f.service.send({ chatId, clientMessageId: "next", text: "Follow-up" });
      await f.adapterFor(chatId, 2);
      expect(adapter.sendTurn.mock.calls[1][0].history[0]).toMatchObject({ text: context + prompt });
      await f.service.closeAll();
    });

    it("keeps the clean title after stopping and projects the same prompt from native history", async () => {
      const text = "[Current workspace context: Mac / ELO]\n\nWhy did the build fail?";
      const f = fixture({ readNativeHistory: async () => ({ events: [{ id: "native", kind: "user", text }] }) });
      const { chat } = await f.service.createAndSend(f.request(codex, text));
      const adapter = await f.adapterFor(chat.id);
      adapter.update({ kind: "native-session", nativeSessionId: "thread" });
      await f.service.stop({ chatId: chat.id });
      await status(f.service, chat.id, "stopped");
      await f.service.closeAll();
      const restarted = new DailyChatService(f.deps);
      expect((await restarted.list()).chats[0].title).toBe("Why did the build fail?");
      expect((await restarted.snapshot({ chatId: chat.id })).snapshot.events[0]).toMatchObject({
        id: "native", text: "Why did the build fail?",
      });
      await restarted.closeAll();
    });

    it.each([
      { language: "en", title: "Image conversation", imageLabel: "(images attached: 1)", role: "Assistant" },
      { language: "zh-CN", title: "图片对话", imageLabel: "（附图 1 张）", role: "助手" },
    ] as const)("uses $language for image fallbacks, adapter turns, titles and promotions", async ({ language, title, imageLabel, role }) => {
      const f = autoTitleFixture({ getLanguage: () => language });
      const images = [{ name: "sample.png", data: "AA==", mimeType: "image/png" }];
      const { chat } = await f.service.createAndSend({ ...f.request(api, ""), images });
      expect(chat.title).toBe(title);
      const adapter = await f.adapterFor(chat.id);
      expect(adapter.sendTurn.mock.calls[0][0]).toMatchObject({ language, text: "", images });
      const { snapshot } = await f.service.snapshot({ chatId: chat.id });
      expect(snapshot.events.find(({ kind }) => kind === "user")?.text).toBe(imageLabel);

      await completeReply(f, chat.id);
      await vi.waitFor(() => expect(f.generateTitle).toHaveBeenCalledWith(
        expect.objectContaining({ language, userText: "", userImageCount: 1 }), api, expect.any(AbortSignal),
      ));
      f.titleResults[0].resolve(undefined);
      const preview = await f.service.promotePreview({
        chatId: chat.id, hostId: "host", directory: "/project", createWorktree: false, targetMode: "workspace-chat", targetAgent: "codex",
      });
      expect(preview.handoffText).toContain(`${role}\n> Visible answer`);
      if (language === "en") expect(title + imageLabel + preview.handoffText).not.toMatch(/\p{Script=Han}/u);
      await f.service.closeAll();
    });
    it.each([api, codex, claude])("titles the first $kind $provider reply and only patches the title", async (binding) => {
      const f = autoTitleFixture();
      const req = f.request(binding);
      const images = binding.provider === "claude" ? undefined : [{ name: "private", data: "AA==", mimeType: "image/png" }];
      const { chat } = await f.service.createAndSend({ ...req, images });
      expect(chat).not.toHaveProperty("autoTitlePending");
      const stored = (await f.store.getRecord(chat.id))!;
      expect(stored.autoTitlePending).toBe(true);

      const adapter = await f.adapterFor(chat.id);
      adapter.update({ kind: "events", upsert: [
        { kind: "thinking", id: "thought", text: "Private reasoning" },
        { kind: "tool", id: "tool", text: "Tool input" },
        { kind: "assistant", id: "a", text: "First paragraph " },
        { kind: "result", id: "result", text: "Tool output" },
        { kind: "assistant", id: "blank", text: "  " },
        { kind: "notice", id: "notice", text: "Internal notice" },
        { kind: "assistant", id: "b", text: "Second paragraph" },
      ] });
      expect(f.generateTitle).not.toHaveBeenCalled();
      adapter.resolve();
      await status(f.service, chat.id, "idle");
      expect(f.generateTitle).toHaveBeenCalledExactlyOnceWith({
        userText: req.text, userImageCount: images?.length ?? 0, assistantText: "First paragraph\n\nSecond paragraph",
      }, stored.binding, expect.any(AbortSignal));
      expect(f.generateTitle.mock.calls[0][1]).not.toBe(stored.binding);
      expect(await f.store.getRecord(chat.id)).not.toHaveProperty("autoTitlePending");

      const before = await f.service.markRead({ chatId: chat.id, readReplySeq: 1 });
      const recordBefore = await f.store.getRecord(chat.id);
      f.titleResults[0].resolve('Title: "Conversation overview"');
      const after = await settleAutoTitle(f.service);
      expect(after).toEqual({
        summaryVersion: before.summaryVersion + 1,
        chats: [{ ...before.chat, title: "Conversation overview" }],
      });
      expect(f.publishSummaryPatch).toHaveBeenLastCalledWith({ summaryVersion: after.summaryVersion, upsert: after.chats[0] });
      expect(await f.store.getRecord(chat.id)).toEqual({ ...recordBefore, title: "Conversation overview" });
      expect(await f.store.getRecord(chat.id)).not.toHaveProperty("customTitle");

      await f.service.send({ chatId: chat.id, text: "Follow-up", clientMessageId: "follow-up" });
      await completeReply(f, chat.id, 2);
      expect(f.generateTitle).toHaveBeenCalledOnce();
      await f.service.closeAll();
    });

    it("titles a retry of the original turn even after the failed attempt advanced the reply sequence", async () => {
      const f = autoTitleFixture();
      const { chat, turnId } = await f.service.createAndSend(f.request());
      const adapter = await f.adapterFor(chat.id);
      reply(adapter, "partial", "A partial reply");
      adapter.resolve({ state: "failed", error: "Connection reset" });
      await status(f.service, chat.id, "error");
      expect(await f.store.getRecord(chat.id)).toMatchObject({ autoTitlePending: true, lastReplySeq: 1 });
      expect(f.generateTitle).not.toHaveBeenCalled();

      expect((await f.service.recover({ chatId: chat.id, turnId, action: "retry" })).turnId).toBe(turnId);
      await completeReply(f, chat.id, 2);
      expect(adapter.sendTurn.mock.lastCall?.[0]).toMatchObject({ turnId, attempt: 2 });
      expect(await f.store.getRecord(chat.id)).toMatchObject({ lastReplySeq: 2 });
      expect(f.generateTitle.mock.calls[0][0].assistantText).toBe("Visible answer");
      f.titleResults[0].resolve("Recovered conversation");
      expect((await settleAutoTitle(f.service)).chats[0]).toMatchObject({ title: "Recovered conversation", lastReplySeq: 2 });
      await f.service.closeAll();
    });

    it.each(["dismiss", "send", "rebind"] as const)("discards first-turn eligibility when the user chooses %s after a silent failure", async (action) => {
      const f = autoTitleFixture();
      const { chat, turnId } = await f.service.createAndSend(f.request());
      const chatId = chat.id;
      const adapter = await f.adapterFor(chatId);
      adapter.resolve({ state: "failed", error: "Unavailable" });
      await status(f.service, chatId, "error");
      expect(await f.store.getRecord(chatId)).toMatchObject({ autoTitlePending: true, lastReplySeq: 0 });
      if (action === "dismiss") {
        await f.service.recover({ chatId, turnId, action: "dismiss" });
        expect(await f.store.getRecord(chatId)).not.toHaveProperty("autoTitlePending");
        expect((await f.service.snapshot({ chatId })).recoveryTurnId).toBeUndefined();
      }
      await f.service.send({ chatId, text: "New question", clientMessageId: "another", ...(action === "rebind" ? { binding: codex } : {}) });
      expect(await f.store.getRecord(chatId)).not.toHaveProperty("autoTitlePending");
      if (action === "rebind") await vi.waitFor(() => expect(f.createAdapter).toHaveBeenCalledTimes(2), { interval: 5 });
      await completeReply(f, chatId, action === "rebind" ? 1 : 2);
      expect(f.generateTitle).not.toHaveBeenCalled();
      await f.service.closeAll();
    });

    it.each(["stopped", "interrupted"] as const)("retains eligibility for a %s first turn with a partial reply", async (state) => {
      const f = autoTitleFixture();
      const { chat } = await f.service.createAndSend(f.request());
      const adapter = await f.adapterFor(chat.id);
      reply(adapter, "partial", "A partial reply");
      adapter.resolve({ state });
      await status(f.service, chat.id, "stopped");
      expect(await f.store.getRecord(chat.id)).toMatchObject({ autoTitlePending: true, lastReplySeq: 1 });
      expect(f.generateTitle).not.toHaveBeenCalled();
      await f.service.closeAll();
    });

    it.each([true, false])("uses only persisted first-turn eligibility on restart (eligible: %s)", async (pending) => {
      const directory = await mkdtemp(join(tmpdir(), "daily-chat-title-restart-"));
      const f = autoTitleFixture({ store: new DailyChatStore(directory) });
      try {
        const original = new DailyChatStore(directory);
        const record: DailyChatRecord = {
          id: pageRecord, driver: "api", binding: api, draftId: "original", title: "Original", pinned: false,
          createdAt: "", updatedAt: "", lastReplySeq: 0, readReplySeq: 0, ...(pending ? { autoTitlePending: true } : {}),
        };
        const turnId = "interrupted";
        await original.createRecord(record, {
          kind: "user", state: "accepted", turnId, draftId: record.draftId, attempt: 1, at: "",
          clientMessageId: "initial", text: "Original question",
        });
        expect((await f.service.snapshot({ chatId: record.id })).recoveryTurnId).toBe(turnId);
        await f.service.recover({ chatId: record.id, turnId, action: "retry" });
        await completeReply(f, record.id);
        expect(f.generateTitle).toHaveBeenCalledTimes(pending ? 1 : 0);
        const title = pending ? "Restored conversation" : record.title;
        f.titleResults[0]?.resolve(title);
        expect((await settleAutoTitle(f.service)).chats[0]).toMatchObject({ title, lastReplySeq: 1 });
        const saved = await new DailyChatStore(directory).getRecord(record.id);
        expect(saved?.title).toBe(title);
        expect(saved).not.toHaveProperty("autoTitlePending");
      } finally {
        await f.service.closeAll();
        await rm(directory, { recursive: true, force: true });
      }
    });

    it.each(["no visible reply", "disabled", "unsupported binding", "no generator"])("consumes eligibility on completion with %s", async (reason) => {
      const options = { isAutoNameEnabled: () => reason !== "disabled" };
      const withGenerator = autoTitleFixture(options);
      const f = reason === "no generator" ? fixture(options) : withGenerator;
      const { chat } = await f.service.createAndSend(f.request(reason === "unsupported binding" ? localBindings[0] : api));
      const adapter = await f.adapterFor(chat.id);
      if (reason === "no visible reply") {
        adapter.update({ kind: "events", upsert: [
          { kind: "thinking", id: "thought", text: "Private reasoning" },
          { kind: "assistant", id: "blank", text: "  " },
        ] });
      } else {
        reply(adapter, "answer", "Visible answer");
      }
      adapter.resolve();
      await status(f.service, chat.id, "idle");
      expect(await f.store.getRecord(chat.id)).not.toHaveProperty("autoTitlePending");
      expect(withGenerator.generateTitle).not.toHaveBeenCalled();
      await f.service.closeAll();
    });

    it.each(["appendTranscript", "updateRecord"] as const)("waits for %s before registering a title job", async (operation) => {
      const f = autoTitleFixture();
      const { chat } = await f.service.createAndSend(f.request());
      const adapter = await f.adapterFor(chat.id);
      f.store[operation].mockRejectedValueOnce(new Error("Disk unavailable"));
      reply(adapter, "answer", "Visible answer");
      adapter.resolve();
      await status(f.service, chat.id, "error");
      expect(await f.store.getRecord(chat.id)).toMatchObject({ autoTitlePending: true, lastReplySeq: 0 });
      expect(f.generateTitle).not.toHaveBeenCalled();
      await f.service.closeAll();
    });

    it.each(["during the first turn", "during generation", "before writeback"])("persists an unchanged manual title %s", async (when) => {
      const f = autoTitleFixture();
      const { chat } = await f.service.createAndSend(f.request());
      const chatId = chat.id;
      if (when !== "during the first turn") {
        await completeReply(f, chatId);
        expect(f.generateTitle).toHaveBeenCalledOnce();
      }
      const req = { chatId, title: chat.title };
      if (when === "before writeback") {
        const started = gate<void>();
        const waiting = gate<DailyChatRecord | undefined>();
        f.store.getRecord.mockImplementationOnce(() => {
          started.resolve();
          return waiting.promise;
        });
        const renaming = f.service.rename(req);
        await started.promise;
        f.titleResults[0].resolve("Generated title");
        await new Promise<void>((resolve) => setImmediate(resolve));
        waiting.resolve(f.store.records.get(chatId));
        await renaming;
      } else {
        await f.service.rename(req);
      }
      expect(await f.store.getRecord(chatId)).toMatchObject({ title: chat.title, customTitle: chat.title });
      expect(await f.store.getRecord(chatId)).not.toHaveProperty("autoTitlePending");
      const writes = f.store.updateRecord.mock.calls.length;
      await f.service.rename(req);
      expect(f.store.updateRecord).toHaveBeenCalledTimes(writes);

      if (when === "during the first turn") {
        await completeReply(f, chatId);
        expect(f.generateTitle).not.toHaveBeenCalled();
      } else {
        expect(f.generateTitle.mock.calls[0][2].aborted).toBe(true);
        f.titleResults[0].resolve("Generated title");
      }
      expect((await settleAutoTitle(f.service)).chats[0].title).toBe(chat.title);
      expect(f.store.updateRecord).not.toHaveBeenCalledWith(chatId, { title: "Generated title", autoTitlePending: undefined });
      await f.service.closeAll();
    });

    it.each(["delete", "quota eviction", "disable", "rebind", "shutdown"] as const)("aborts a stalled generator on %s and ignores its late result", async (action) => {
      let enabled = true;
      const f = autoTitleFixture({ isAutoNameEnabled: () => enabled });
      const { chat } = await f.service.createAndSend(f.request());
      const chatId = chat.id;
      await completeReply(f, chatId);
      expect(f.generateTitle).toHaveBeenCalledOnce();
      const signal = f.generateTitle.mock.calls[0][2];
      const abort = vi.fn();
      signal.addEventListener("abort", abort);
      expect(signal.aborted).toBe(false);

      switch (action) {
        case "delete":
          await f.service.delete({ chatId: chatId.toUpperCase() });
          expect(await f.store.getRecord(chatId)).toBeUndefined();
          break;
        case "quota eviction": {
          const saved = (await f.store.getRecord(chatId))!;
          for (let index = 1; index < DAILY_CHAT_STORE_MAX_RECORDS; index += 1) {
            const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
            f.store.records.set(id, { ...saved, id, draftId: id, pinned: true });
          }
          await f.service.createAndSend(f.request());
          expect(await f.store.getRecord(chatId)).toBeUndefined();
          expect(f.store.deleteRecord).toHaveBeenCalledExactlyOnceWith(chatId, expect.any(Function));
          break;
        }
        case "disable":
          enabled = false;
          f.service.cancelAutoTitleJobs();
          enabled = true;
          break;
        case "rebind":
          await f.service.send({ chatId, clientMessageId: "switch", text: "Switch provider", binding: codex });
          expect(await f.store.getRecord(chatId)).toMatchObject({ binding: codex, title: chat.title });
          break;
        case "shutdown": {
          const closing = f.service.closeAll();
          expect(abort).toHaveBeenCalledOnce();
          await closing;
          break;
        }
      }
      expect(signal.aborted).toBe(true);
      expect(abort).toHaveBeenCalledOnce();
      await f.service.closeAll();
      const before = await f.service.list();
      f.titleResults[0].resolve("Stale generated title");
      expect(await settleAutoTitle(f.service)).toEqual(before);
      expect(f.store.updateRecord).not.toHaveBeenCalledWith(chatId, { title: "Stale generated title", autoTitlePending: undefined });
    });

    it.each([{ limit: undefined, pending: 4 }, { limit: 2, pending: 2 }, { limit: 0, pending: 0 }])(
      "runs one generator at a time and keeps the last $pending waiting jobs",
      async ({ limit, pending }) => {
        const f = autoTitleFixture({ maxPendingAutoTitleJobs: limit });
        const first = await f.service.createAndSend(f.request(codex, "First question"));
        await completeReply(f, first.chat.id);
        const launches = Array.from({ length: pending + 1 }, (_, index) => `Queued question ${index}`);
        for (const question of launches) {
          const { chat } = await f.service.createAndSend(f.request(api, question));
          await completeReply(f, chat.id);
          expect(f.generateTitle).toHaveBeenCalledOnce();
          expect(await f.store.getRecord(chat.id)).not.toHaveProperty("autoTitlePending");
        }

        expect(f.generateTitle.mock.calls[0][2].aborted).toBe(false);
        f.titleResults[0].resolve(undefined);
        for (const [index, question] of launches.slice(1).entries()) {
          await settleAutoTitle(f.service);
          expect(f.generateTitle).toHaveBeenCalledTimes(index + 2);
          expect(f.generateTitle.mock.lastCall?.[0].userText).toBe(question);
          f.titleResults[index + 1].resolve(undefined);
        }
        await settleAutoTitle(f.service);
        expect(f.generateTitle.mock.calls.map(([input]) => input.userText)).toEqual(["First question", ...launches.slice(1)]);
        await f.service.closeAll();
      },
    );

    it("clears waiting jobs on disable and preserves single concurrency until a cancelled generator returns", async () => {
      let enabled = true;
      const f = autoTitleFixture({ isAutoNameEnabled: () => enabled });
      const startAndFinish = async (text: string, binding: DailyChatTargetBinding = api) => {
        const { chat } = await f.service.createAndSend(f.request(binding, text));
        await completeReply(f, chat.id);
        return chat.id;
      };
      const first = await startAndFinish("Running question", codex);
      const queued = await startAndFinish("Discarded question");
      expect(f.generateTitle).toHaveBeenCalledOnce();
      enabled = false;
      f.service.cancelAutoTitleJobs();
      expect(f.generateTitle.mock.calls[0][2].aborted).toBe(true);
      enabled = true;
      await startAndFinish("Accepted after enabling");
      expect(f.generateTitle).toHaveBeenCalledOnce();

      f.titleResults[0].resolve("Stale title");
      await settleAutoTitle(f.service);
      expect(f.generateTitle).toHaveBeenCalledTimes(2);
      expect(f.generateTitle.mock.lastCall?.[0].userText).toBe("Accepted after enabling");
      expect((await f.store.getRecord(first))?.title).toBe("Running question");
      expect((await f.store.getRecord(queued))?.title).toBe("Discarded question");
      await f.service.closeAll();
      f.titleResults[1].resolve(undefined);
    });

    it.each(["rename", "delete", "rebind"] as const)("removes only the affected waiting job on %s", async (action) => {
      const f = autoTitleFixture();
      const first = await f.service.createAndSend(f.request(claude));
      await completeReply(f, first.chat.id);
      const affected = await f.service.createAndSend(f.request(api, "Affected conversation"));
      await completeReply(f, affected.chat.id);
      const other = await f.service.createAndSend(f.request(api, "Other conversation"));
      await completeReply(f, other.chat.id);
      expect(f.generateTitle).toHaveBeenCalledOnce();

      const chatId = affected.chat.id;
      if (action === "rename") await f.service.rename({ chatId, title: affected.chat.title });
      if (action === "delete") await f.service.delete({ chatId });
      if (action === "rebind") {
        await f.service.send({ chatId, clientMessageId: "rebind", text: "Switch provider", binding: codex });
      }
      expect(f.generateTitle.mock.calls[0][2].aborted).toBe(false);
      f.titleResults[0].resolve(undefined);
      await settleAutoTitle(f.service);
      expect(f.generateTitle.mock.calls.map(([input]) => input.userText)).toEqual([first.chat.title, other.chat.title]);
      f.titleResults[1].resolve("Other title");
      expect((await settleAutoTitle(f.service)).chats.find(({ id }) => id === other.chat.id)?.title).toBe("Other title");
      await f.service.closeAll();
    });

    it.each(["foreground turn", "setting disabled"])("drops a queued job on %s when it is ready to start", async (reason) => {
      let enabled = true;
      const f = autoTitleFixture({ isAutoNameEnabled: () => enabled });
      const first = await f.service.createAndSend(f.request(codex));
      await completeReply(f, first.chat.id);
      const next = await f.service.createAndSend(f.request(api));
      await completeReply(f, next.chat.id);
      if (reason === "foreground turn") {
        const foreground = await f.service.createAndSend(f.request(api));
        await f.adapterFor(foreground.chat.id);
      } else {
        enabled = false;
      }
      f.titleResults[0].resolve("Generated title");
      const after = await settleAutoTitle(f.service);
      expect(f.generateTitle).toHaveBeenCalledOnce();
      expect(after.chats.find(({ id }) => id === next.chat.id)?.title).toBe(next.chat.title);
      expect(after.chats.find(({ id }) => id === first.chat.id)?.title).toBe(reason === "setting disabled" ? first.chat.title : "Generated title");
      await f.service.closeAll();
    });

    it("retains only redacted, bounded excerpts while a title waits in the queue", async () => {
      const f = autoTitleFixture();
      const first = await f.service.createAndSend(f.request(codex));
      await completeReply(f, first.chat.id);
      const secret = "sk-abc123DEF456";
      const userText = `Configuration question ${secret}\n${"a".repeat(99_900)}`;
      const assistantText = `Rotate the key ${secret}\n${"b".repeat(99_900)}`;
      const waiting = await f.service.createAndSend(f.request(api, userText));
      const adapter = await f.adapterFor(waiting.chat.id);
      reply(adapter, "answer", assistantText);
      adapter.resolve();
      await status(f.service, waiting.chat.id, "idle");

      const input = f.service["autoTitleQueue"][0].input;
      expect(input.userText).toContain("Configuration question");
      expect(input.assistantText).toContain("Rotate the key");
      expect(input.userText.length).toBeLessThanOrEqual(1_000);
      expect(input.assistantText.length).toBeLessThanOrEqual(800);
      expect(JSON.stringify(input)).not.toContain(secret);
      expect(f.generateTitle).toHaveBeenCalledOnce();

      f.titleResults[0].resolve(undefined);
      await settleAutoTitle(f.service);
      expect(f.generateTitle.mock.lastCall?.[0]).toEqual(input);
      f.titleResults[1].resolve(undefined);
      await f.service.closeAll();
    });

    it("discards expired waiting jobs and uses only the remaining enqueue-time budget", async () => {
      let now = 50_000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      const timeout = vi.spyOn(AbortSignal, "timeout");
      const f = autoTitleFixture();
      try {
        const first = await f.service.createAndSend(f.request(codex, "Running question"));
        await completeReply(f, first.chat.id);
        const expired = await f.service.createAndSend(f.request(api, "Expired question"));
        await completeReply(f, expired.chat.id);
        now += 4_000;
        const remaining = await f.service.createAndSend(f.request(api, "Question within budget"));
        await completeReply(f, remaining.chat.id);
        expect(f.generateTitle).toHaveBeenCalledOnce();

        now += 6_000;
        f.titleResults[0].resolve(undefined);
        await settleAutoTitle(f.service);
        expect(f.generateTitle.mock.calls.map(([input]) => input.userText)).toEqual(["Running question", "Question within budget"]);
        expect(timeout.mock.calls).toEqual([[15_000], [4_000]]);

        now += 4_000;
        f.titleResults[1].resolve("Late generated title");
        await settleAutoTitle(f.service);
        expect((await f.store.getRecord(expired.chat.id))?.title).toBe(expired.chat.title);
        expect((await f.store.getRecord(remaining.chat.id))?.title).toBe(remaining.chat.title);
      } finally {
        clock.mockRestore();
        timeout.mockRestore();
        await f.service.closeAll();
      }
    });

    it.each([api, codex])("preempts a running $kind title when a foreground model uses the same resource", async (binding) => {
      const f = autoTitleFixture();
      const first = await f.service.createAndSend(f.request(binding));
      await completeReply(f, first.chat.id);
      const signal = f.generateTitle.mock.calls[0][2];
      expect(signal.aborted).toBe(false);

      const otherModel = { ...binding, model: "other-model" };
      const choice = f.choices.find(({ binding: option }) => option.provider === binding.provider)!;
      f.choices.push({ ...choice, id: "other-model", model: otherModel.model, binding: otherModel });
      const foreground = await f.service.createAndSend(f.request(otherModel));
      expect(signal.aborted).toBe(true);
      await f.adapterFor(foreground.chat.id);

      f.titleResults[0].resolve("Cancelled title");
      await settleAutoTitle(f.service);
      expect((await f.store.getRecord(first.chat.id))?.title).toBe(first.chat.title);
      await f.service.closeAll();
    });

    it("gives the last native slot to foreground turns and drops waiting CLI titles when slots are full", async () => {
      const f = autoTitleFixture({ maxActiveNativeProcesses: 2 });
      const first = await f.service.createAndSend(f.request(codex));
      await completeReply(f, first.chat.id);
      const signal = f.generateTitle.mock.calls[0][2];

      const apiTurn = await f.service.createAndSend(f.request(api));
      expect(signal.aborted).toBe(false);
      await f.adapterFor(apiTurn.chat.id);
      const nativeTurn = await f.service.createAndSend(f.request(claude));
      expect(signal.aborted).toBe(true);
      await completeReply(f, nativeTurn.chat.id);
      expect(f.service["autoTitleQueue"]).toHaveLength(1);

      f.titleResults[0].resolve(undefined);
      await settleAutoTitle(f.service);
      expect(f.generateTitle).toHaveBeenCalledOnce();
      expect((await f.store.getRecord(nativeTurn.chat.id))?.title).toBe(nativeTurn.chat.title);
      await f.service.closeAll();
    });

    it("captures the first turn's auth fingerprint before sending and passes it to the generator", async () => {
      const fingerprint = gate<string>();
      const resolveAuthFingerprint = vi.fn(() => fingerprint.promise);
      const f = autoTitleFixture({ resolveAuthFingerprint });
      const { chat } = await f.service.createAndSend(f.request());
      await vi.waitFor(() => expect(resolveAuthFingerprint).toHaveBeenCalledExactlyOnceWith(api));
      expect(f.adapters.get(chat.id)?.sendTurn).not.toHaveBeenCalled();
      fingerprint.resolve("original-auth-version");
      resolveAuthFingerprint.mockResolvedValue("new-auth-version");
      await completeReply(f, chat.id);
      expect(f.generateTitle.mock.calls[0][0]).toMatchObject({ authFingerprint: "original-auth-version" });
      f.titleResults[0].resolve(undefined);

      await f.service.send({ chatId: chat.id, clientMessageId: "follow-up", text: "Follow-up" });
      await completeReply(f, chat.id, 2);
      expect(resolveAuthFingerprint).toHaveBeenCalledOnce();
      await f.service.closeAll();
    });

    it("keeps the visible title when writing a generated title fails", async () => {
      const f = autoTitleFixture();
      const { chat } = await f.service.createAndSend(f.request());
      await completeReply(f, chat.id);
      const before = await f.service.list();
      f.store.updateRecord.mockRejectedValueOnce(new Error("Disk unavailable"));
      f.titleResults[0].resolve("Undeliverable title");

      expect(await settleAutoTitle(f.service)).toEqual(before);
      expect(f.store.updateRecord).toHaveBeenCalledWith(chat.id, { title: "Undeliverable title", autoTitlePending: undefined });
      await f.service.send({ chatId: chat.id, clientMessageId: "next", text: "Follow-up" });
      const adapter = await f.adapterFor(chat.id, 2);
      const working = await f.service.list();
      adapter.update({ kind: "prompt", prompt: { id: "prompt", kind: "question", title: "Continue?", options: [] } });
      expect(f.publishSummaryPatch).toHaveBeenLastCalledWith({
        summaryVersion: working.summaryVersion + 1,
        upsert: { ...working.chats[0], status: "waiting", hasPendingPrompt: true },
      });
      await f.service.closeAll();
    });

    it("allows an already started local title write to finish during shutdown", async () => {
      const f = autoTitleFixture();
      const { chat } = await f.service.createAndSend(f.request());
      await completeReply(f, chat.id);
      const started = gate<void>();
      const persist = gate<void>();
      const updateRecord = f.store.updateRecord.getMockImplementation()!;
      f.store.updateRecord.mockImplementationOnce(async (id, update) => {
        started.resolve();
        await persist.promise;
        return updateRecord(id, update);
      });
      f.titleResults[0].resolve("Final title");
      await started.promise;
      const done = vi.fn();
      const closing = f.service.closeAll().then(done);
      try {
        expect(f.generateTitle.mock.calls[0][2].aborted).toBe(true);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(done).not.toHaveBeenCalled();
      } finally {
        persist.resolve();
        await closing;
      }
      expect((await f.service.list()).chats[0].title).toBe("Final title");
    });
  });
});
