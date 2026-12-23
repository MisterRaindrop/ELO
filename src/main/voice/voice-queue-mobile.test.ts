import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot } from "../../shared/contracts";
import type { VoiceDiscussion, VoiceQueuedMessage } from "../../shared/voice";
import { VoiceService } from "./voice-service";
import { MobileDiscussions } from "../mobile/mobile-discussions";
import { ProjectReader } from "./project-reader";

const queued: VoiceQueuedMessage = { id: "q", text: "Synthetic request", createdAt: 1, status: "failed", error: "Interrupted", settings: { backend: "codex", voice: "vivian", playback: "steady" } };
describe("durable mobile queue operations", () => {
  let root: string; let service: VoiceService; let discussion: VoiceDiscussion; let services: VoiceService[];
  const forbidden = vi.fn(async () => { throw new Error("Real execution forbidden"); });
  function open() {
    const value = new VoiceService({ dataDirectory: root, keychainService: "temporary-mobile-queue",
      snapshot: () => ({ hosts: [], tasks: [], stages: [], language: "zh-CN" }) as unknown as AppSnapshot,
      projects: new ProjectReader({ run: forbidden }), keychain: { getSecret: forbidden, setSecret: forbidden, deleteSecret: forbidden },
      environmentKey: () => "", fetch: forbidden,
      subscription: { account: forbidden, voices: forbidden, models: forbidden, login: forbidden, live: forbidden, chat: forbidden, text: forbidden, speak: forbidden, stop: forbidden, dispose: vi.fn() },
    }); services.push(value); return value;
  }
  const input = async (action: string, key = "a") => ({ id: discussion.id, itemId: queued.id, revision: (await service.mobileQueue({ id: discussion.id })).items[0].revision, action, operationKey: key.repeat(64) });
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "moshi-mobile-queue-")); services = []; forbidden.mockClear(); service = open(); discussion = await service.create(); discussion = await service.save(discussion.id, [], "draft stays", [queued]); });
  afterEach(async () => { services.forEach((value) => value.dispose()); await rm(root, { recursive: true, force: true }); expect(forbidden).not.toHaveBeenCalled(); });

  it("preserves failed status, settings, draft and history when editing and rejects stale revisions", async () => {
    const edit = { ...await input("edit"), text: "New text" };
    const stale = await input("withdraw", "b");
    await service.appendMessage(discussion.id, { id: "phone", role: "user", origin: "text", timestamp: 2, text: "Another message" });
    await service.updateMobileQueue(edit);
    const saved = (await service.list())[0];
    expect(saved).toMatchObject({ draft: "draft stays", queue: [{ ...queued, text: "New text" }], messages: [{ id: "phone" }] });
    await expect(service.updateMobileQueue(stale)).rejects.toThrow("已变化");
    expect((await service.mobileQueue({ id: discussion.id })).items[0]).not.toHaveProperty("settings");
  });
  it("does not replay a successful retry after execution fails again and the process restarts", async () => {
    const retry = await input("retry");
    await Promise.all([service.updateMobileQueue(retry), service.updateMobileQueue(retry)]);
    const head = (await service.list())[0].queue![0]; const claim = await service.claimQueuedMessage(discussion.id, head, "desktop");
    await service.finishQueuedMessage(claim.token!, "desktop", { kind: "failed", error: "Interrupted" });
    service.dispose(); service = open();
    expect(await service.updateMobileQueue(retry)).toMatchObject({ applied: true });
    expect((await service.list())[0].queue![0].status).toBe("failed");
    await expect(service.updateMobileQueue({ ...retry, action: "withdraw" })).rejects.toThrow("同一操作编号");
  });
  it("rejects all running edits and a stale operation that races with desktop claiming", async () => {
    await service.updateMobileQueue(await input("retry"));
    const stale = await input("withdraw", "b");
    const claim = await service.claimQueuedMessage(discussion.id, (await service.list())[0].queue![0], "desktop");
    await expect(service.updateMobileQueue(stale)).rejects.toThrow("已变化");
    for (const action of ["withdraw", "retry", "edit"]) await expect(service.updateMobileQueue({ ...await input(action, "c"), ...(action === "edit" ? { text: "no" } : {}) })).rejects.toThrow("正在执行");
    expect(JSON.stringify(await service.mobileQueue({ id: discussion.id }))).not.toContain(claim.token!);
  });
  it("edits a waiting tail without disturbing the running head or its completion", async () => {
    const initial = { ...queued, status: "queued" as const, error: undefined };
    await service.save(discussion.id, [], "draft stays", [initial, { ...queued, id: "tail" }]);
    const claim = await service.claimQueuedMessage(discussion.id, initial, "desktop");
    const tail = (await service.mobileQueue({ id: discussion.id })).items[1];
    await service.updateMobileQueue({ id: discussion.id, itemId: tail.id, revision: tail.revision, action: "edit", text: "Changed tail", operationKey: "b".repeat(64) });
    await service.finishQueuedMessage(claim.token!, "desktop", { kind: "completed" });
    expect((await service.list())[0]).toMatchObject({ draft: "draft stays", queue: [{ id: "tail", text: "Changed tail", status: "failed" }], messages: [{ id: "q" }] });
  });

  it("makes withdrawal replayable even after the discussion was deleted", async () => {
    const withdraw = await input("withdraw"); await service.updateMobileQueue(withdraw);
    expect((await service.list())[0].queue).toEqual([]); await service.delete(discussion.id);
    service.dispose(); service = open();
    expect(await service.updateMobileQueue(withdraw)).toEqual({ id: discussion.id, applied: true, deleted: true });
    expect(await service.list()).toEqual([]);
  });
  it("commits neither edits nor receipts on disk failure and permits the original retry", async () => {
    const edit = { ...await input("edit"), text: "Persist this" }; const before = await readFile(join(root, "voice-discussions.json"));
    await mkdir(join(root, "voice-discussions.json.tmp")); await expect(service.updateMobileQueue(edit)).rejects.toThrow();
    expect(await readFile(join(root, "voice-discussions.json"))).toEqual(before);
    expect((await service.list())[0].queue![0].text).toBe(queued.text);
    await rm(join(root, "voice-discussions.json.tmp"), { recursive: true }); await service.updateMobileQueue(edit);
    service.dispose(); service = open(); expect((await service.list())[0].queue![0].text).toBe("Persist this");
  });
  it("rejects empty, oversized, unsupported and content-changing non-edit requests", async () => {
    const base = await input("edit");
    for (const text of [" ", "x".repeat(221), "😀".repeat(111)]) await expect(service.updateMobileQueue({ ...base, text })).rejects.toThrow("220");
    for (const action of ["run", "retry", "withdraw"]) await expect(service.updateMobileQueue({ ...base, action, text: "not allowed" })).rejects.toThrow();
    await expect(service.updateMobileQueue({ ...base, text: "valid", operationKey: "forged" })).rejects.toThrow();
  });
  it("appends concurrent phone messages once and preserves the current head, draft and settings", async () => {
    const add = { id: discussion.id, text: "From phone", backend: "codex", operationKey: "b".repeat(64), settings: { backend: "forged" }, token: "ignored" };
    await Promise.all([service.addMobileQueue(add), service.addMobileQueue(add), service.addMobileQueue({ ...add, operationKey: "c".repeat(64) })]);
    const saved = (await service.list())[0]; expect(saved.draft).toBe("draft stays"); expect(saved.queue).toHaveLength(3);
    expect(saved.queue![0]).toEqual(queued);
    expect(saved.queue![1]).toMatchObject({ origin: "phone", text: "From phone", status: "queued", settings: { backend: "codex", voice: "vivian", playback: "steady", reasoningEffort: "auto" } });
    expect(saved.queue![1].id).not.toBe(saved.queue![2].id);
    expect(saved.queue![1]).not.toHaveProperty("token");
  });
  it("recovers an enqueue receipt after execution and restart without adding the message again", async () => {
    await service.save(discussion.id, [], "draft stays", []);
    const add = { id: discussion.id, text: "Only once", backend: "ollama", operationKey: "b".repeat(64) };
    await service.addMobileQueue(add);
    const head = (await service.list())[0].queue![0]; const claim = await service.claimQueuedMessage(discussion.id, head, "desktop");
    await service.finishQueuedMessage(claim.token!, "desktop", { kind: "completed" });
    service.dispose(); service = open(); await service.addMobileQueue(add);
    expect((await service.list())[0]).toMatchObject({ queue: [], messages: [{ id: head.id, text: "Only once" }] });
    await expect(service.addMobileQueue({ ...add, backend: "claude" })).rejects.toThrow("同一操作编号");
    await service.delete(discussion.id); expect(await service.addMobileQueue(add)).toMatchObject({ applied: true, deleted: true });
    expect(await service.list()).toEqual([]);
  });
  it("checks capacity atomically and does not remember failed writes as successful enqueues", async () => {
    const add = { id: discussion.id, text: "Retry disk", backend: "codex", operationKey: "b".repeat(64) };
    await mkdir(join(root, "voice-discussions.json.tmp")); await expect(service.addMobileQueue(add)).rejects.toThrow();
    expect((await service.list())[0].queue).toHaveLength(1);
    await rm(join(root, "voice-discussions.json.tmp"), { recursive: true }); await service.addMobileQueue(add);
    const saved = (await service.list())[0];
    await service.save(discussion.id, [], "draft stays", Array.from({ length: 19 }, (_, i) => ({ ...queued, id: `item-${i}` })));
    const results = await Promise.allSettled([service.addMobileQueue({ ...add, operationKey: "c".repeat(64) }), service.addMobileQueue({ ...add, operationKey: "d".repeat(64) })]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect((await service.list())[0].queue).toHaveLength(20); expect(saved.queue).toHaveLength(2);
  });
  it("rejects invalid enqueues and remote Claude projects before writing", async () => {
    const add = { id: discussion.id, text: "valid", backend: "codex", operationKey: "b".repeat(64) };
    for (const bad of [{ text: " " }, { text: "😀".repeat(111) }, { backend: "api" }, { operationKey: "forged" }]) await expect(service.addMobileQueue({ ...add, ...bad })).rejects.toThrow();
    service.dispose();
    await writeFile(join(root, "voice-discussions.json"), JSON.stringify([{ ...discussion, context: { ...discussion.context, source: { hostId: "removed-remote", sessionId: "s" } } }]));
    service = open(); await expect(service.addMobileQueue({ ...add, backend: "claude" })).rejects.toThrow("远端项目");
    expect((await service.list())[0].queue).toHaveLength(1);
  });
  it("holds desktop queue claims until a cancelled mobile reply really settles", async () => {
    await service.save(discussion.id, [], "draft stays", []);
    let finish!: (value: { text: string }) => void;
    const local = { agentText: vi.fn(() => new Promise<{ text: string }>((resolve) => { finish = resolve; })), cancel: vi.fn(async () => ({ cancelled: true })) };
    const mobile = new MobileDiscussions(service, local, () => true);
    const pending = mobile.send({ id: discussion.id, requestId: "mobile-run", text: "Mobile reply", backend: "ollama" });
    const failure = expect(pending).rejects.toThrow("已取消");
    await vi.waitFor(() => expect(local.agentText).toHaveBeenCalledTimes(1));
    const other = new MobileDiscussions(service, local, () => true);
    await expect(other.send({ id: discussion.id, requestId: "other-run", text: "No overlap", backend: "ollama" })).rejects.toThrow("正在处理");
    await service.addMobileQueue({ id: discussion.id, text: "Wait for reply", backend: "ollama", operationKey: "c".repeat(64) });
    const head = (await service.list())[0].queue![0];
    expect((await service.claimQueuedMessage(discussion.id, head, "desktop")).token).toBeUndefined();
    await mobile.cancel({ requestId: "mobile-run" });
    expect((await service.claimQueuedMessage(discussion.id, head, "desktop")).token).toBeUndefined();
    finish({ text: "cancelled late reply" }); await failure;
    expect((await service.claimQueuedMessage(discussion.id, head, "desktop")).token).toBeTruthy();
    expect((await service.list())[0].messages.map((message) => message.text)).toEqual(["Mobile reply"]);
  });
  it("blocks mobile sends and summaries behind a queue, then releases failed validation reservations", async () => {
    const mobile = new MobileDiscussions(service, { agentText: forbidden, cancel: forbidden }, () => true);
    await expect(mobile.send({ id: discussion.id, requestId: "blocked", text: "No jump" })).rejects.toThrow("待处理队列");
    await expect(mobile.summarize({ id: discussion.id, requestId: "summary" })).rejects.toThrow("待处理队列");
    expect((await service.list())[0].messages).toEqual([]);
    await service.save(discussion.id, [], "draft stays", []);
    await expect(mobile.send({ id: discussion.id, requestId: "invalid", text: "Invalid", backend: "ollama", reasoningEffort: "max" })).rejects.toThrow("思考深度");
    const release = await service.reserveMobileTurn(discussion.id); release(); release();
    const next = await service.reserveMobileTurn(discussion.id); next();
  });

});
