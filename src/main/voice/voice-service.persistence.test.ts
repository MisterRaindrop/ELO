import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot } from "../../shared/contracts";
import type { VoiceMessage } from "../../shared/voice";
import { ProjectReader } from "./project-reader";
import { VoiceService } from "./voice-service";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

const message: VoiceMessage = { id: "pending-phone-message", role: "user", text: "Keep until saved", timestamp: 1, origin: "text" };

describe("committed discussion history", () => {
  let root: string;
  let service: VoiceService;
  let services: VoiceService[];
  let releases: Array<() => void>;
  const source = { hostId: "test-host", sessionId: "test-shell" };
  const snapshot = { language: "zh-CN", tasks: [], stages: [], hosts: [{
    host: { id: source.hostId, displayName: "Temporary host", address: "test.invalid", sshPort: 22, username: "test", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "now", updatedAt: "now" },
    runtimeState: "online", sessions: [{ id: source.sessionId, hostId: source.hostId, provider: "shell", remoteSessionId: "test-shell", runtimeState: "ready" }],
  }] } as AppSnapshot;
  function open() {
    const result = new VoiceService({ dataDirectory: root, keychainService: "temporary-history-test", snapshot: () => structuredClone(snapshot),
      keychain: { getSecret: vi.fn(), setSecret: vi.fn(), deleteSecret: vi.fn() }, projects: new ProjectReader({ run: vi.fn() }),
      environmentKey: () => "", fetch: vi.fn(async () => { throw new Error("No provider permitted"); }),
      subscription: { account: vi.fn(), voices: vi.fn(), models: vi.fn(), login: vi.fn(), live: vi.fn(), chat: vi.fn(), text: vi.fn(), speak: vi.fn(), stop: vi.fn(), dispose: vi.fn() },
    });
    services.push(result); return result;
  }
  const disk = async () => JSON.parse(await readFile(join(root, "voice-discussions.json"), "utf8"));
  async function holdRename(fail: boolean) {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let entered!: () => void; let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; }); releases.push(release);
    vi.mocked(rename).mockImplementationOnce(async (...args) => {
      entered(); await gate;
      if (fail) throw new Error("Temporary rename failure");
      await fs.rename(...args);
    });
    return { started, release };
  }
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "moshi-committed-history-")); services = []; releases = [];
    service = open();
  });
  afterEach(async () => {
    releases.forEach((release) => release()); services.forEach((item) => item.dispose());
    vi.mocked(rename).mockReset().mockImplementation((await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).rename);
    await rm(root, { recursive: true, force: true });
  });

  it("keeps a saved queue when a voice preset is no longer available", async () => {
    const discussion = await service.create();
    const settings = { backend: "codex", playback: "steady" };
    const oldQueue = ["obsolete-preset", "custom_0123456789abcdef"].map((voice, index) => ({
      id: `queued-${index}`, text: "Keep queued", createdAt: index, status: "queued", settings: { ...settings, voice },
    }));
    await writeFile(join(root, "voice-discussions.json"), JSON.stringify([{ ...discussion, queue: oldQueue }]));
    expect((await open().list())[0]?.queue).toEqual([
      { ...oldQueue[0], settings: { ...settings, voice: "vivian" } },
      oldQueue[1],
    ]);
  });

  it("drafts only the edited discussion and keeps unrelated live records and receipt history intact", async () => {
    const edited = await service.createOnce(undefined, "a".repeat(64));
    const other = await service.createOnce(undefined, "b".repeat(64));
    await service.appendMessage(other.id, message);
    const { context, messages, queue } = other;
    const add = { id: edited.id, text: "queued", backend: "codex", operationKey: "c".repeat(64) };
    const clone = vi.spyOn(globalThis, "structuredClone");
    try {
      await service.addMobileQueue(add);
      expect(clone).toHaveBeenCalledTimes(1);
      expect(clone.mock.calls[0]![0]).toBe(edited);
      expect(edited.queue?.[0]?.text).toBe("queued");
      expect(other.context).toBe(context);
      expect(other.messages).toBe(messages);
      expect(other.queue).toBe(queue);
    } finally { clone.mockRestore(); }
    expect((await disk()).creationReceipts).toHaveLength(3);
    const reopened = open();
    expect((await reopened.createOnce(undefined, "b".repeat(64))).messages).toEqual([message]);
    const writes = vi.mocked(rename).mock.calls.length;
    await reopened.addMobileQueue(add);
    expect(vi.mocked(rename).mock.calls.length).toBe(writes);
  });

  it("isolates in-place queue edits and their receipts across a failed rename and retry", async () => {
    const active = await service.create();
    const id = active.id;
    await service.addMobileQueue({ id, text: "before", backend: "codex", operationKey: "c".repeat(64) });
    const item = (await service.mobileQueue({ id })).items[0]!;
    const edit = { id, itemId: item.id, revision: item.revision, action: "edit", text: "after", operationKey: "d".repeat(64) };
    const old = await disk();
    const held = await holdRename(true);
    const failed = expect(service.updateMobileQueue(edit)).rejects.toThrow("Temporary rename failure");
    await held.started;
    expect(active.queue?.[0]?.text).toBe("before");
    expect(await disk()).toEqual(old);
    held.release();
    await failed;
    expect((await service.mobileQueue({ id })).items[0]).toEqual(item);
    expect(await disk()).toEqual(old);
    await service.updateMobileQueue(edit);
    expect(active.queue?.[0]?.text).toBe("after");
    const saved = await disk();
    expect(saved.creationReceipts).toHaveLength(2);
    await open().updateMobileQueue(edit);
    expect(await disk()).toEqual(saved);
  });

  it("keeps the old messages, draft and queue when a real disk write fails, then accepts the same message ID", async () => {
    const discussion = await service.create();
    const queue = [{ id: "queue-1", text: "next", createdAt: 1, status: "queued", settings: { backend: "codex", voice: "vivian", playback: "steady" } }];
    await service.save(discussion.id, [], "saved draft", queue);
    const before = await disk();
    await mkdir(join(root, "voice-discussions.json.tmp"));
    await expect(service.save(discussion.id, [message], "", [])).rejects.toThrow();
    expect(await service.list()).toEqual(before); expect(await disk()).toEqual(before);
    expect(await open().list()).toEqual(before);
    await rm(join(root, "voice-discussions.json.tmp"), { recursive: true });
    await service.save(discussion.id, [message], "", []);
    expect((await service.list())[0]).toMatchObject({ messages: [message], draft: "", queue: [] });
    expect(await open().list()).toEqual(await service.list());
  });

  it("keeps the assistant's tool timeline with its reply across a restart", async () => {
    const discussion = await service.create();
    await service.appendMessage(discussion.id, { id: "question", role: "user", text: "今天任务是什么", timestamp: 1, origin: "text" });
    await service.appendMessage(discussion.id, { id: "question-reply", role: "assistant", text: "当前没有待办。", timestamp: 2, origin: "text",
      modelLabel: "Codex", progressSteps: ["正在读取任务板", "已读取任务板"] });
    expect((await open().list())[0]?.messages).toMatchObject([
      { id: "question", role: "user" },
      { id: "question-reply", role: "assistant", modelLabel: "Codex", progressSteps: ["正在读取任务板", "已读取任务板"] },
    ]);
  });

  it("does not expose an in-flight failed save or include it in another discussion or context write", async () => {
    const first = await service.create(source); const second = await service.create();
    const held = await holdRename(true);
    const saving = service.save(first.id, [message], "unsaved");
    const failure = expect(saving).rejects.toThrow("Temporary rename failure");
    await held.started;
    const observed = (await service.list()).find((item) => item.id === first.id)!;
    const other = service.save(second.id, [{ ...message, id: "other-message" }], "other draft");
    const context = service.refreshContext(first.id, { ...source, terminalSnapshot: "new screen", sessionRuntimeState: "completed" });
    held.release(); await failure; await Promise.all([other, context]);
    expect(observed.messages).toEqual([]);
    const current = (await service.list()).find((item) => item.id === first.id)!;
    expect(current).toMatchObject({ messages: [], draft: "", context: { terminalSnapshot: "new screen" } });
    expect(await disk()).not.toEqual(expect.arrayContaining([expect.objectContaining({ messages: [message] })]));
    expect((await open().list()).find((item) => item.id === first.id)).toEqual(current);
    await service.save(first.id, [message], "retried");
    expect((await open().list()).find((item) => item.id === second.id)?.messages[0]?.id).toBe("other-message");
  });

  it("publishes successful saves only after rename and preserves concurrent message and context updates", async () => {
    const first = await service.create(source); const second = await service.create();
    const held = await holdRename(false);
    const saving = service.save(first.id, [message], "first draft");
    await held.started;
    const visibleBeforeCommit = structuredClone(await service.list());
    const other = service.save(second.id, [{ ...message, id: "second" }], "second draft");
    const context = service.refreshContext(first.id, { ...source, terminalSnapshot: "concurrent screen" });
    held.release(); await Promise.all([saving, other, context]);
    expect(visibleBeforeCommit.every((item) => item.messages.length === 0)).toBe(true);
    const records = await open().list();
    expect(records.find((item) => item.id === first.id)).toMatchObject({ messages: [message], draft: "first draft", context: { terminalSnapshot: "concurrent screen" } });
    expect(records.find((item) => item.id === second.id)?.messages[0]?.id).toBe("second");
    expect(records).toEqual(await service.list());
  });

  it.each(["delete", "clear"] as const)("keeps records visible after failed %s without overwriting a queued successful save", async (operation) => {
    const discussion = await service.create();
    const held = await holdRename(true);
    const deleting = operation === "delete" ? service.delete(discussion.id) : service.clear();
    const failure = expect(deleting).rejects.toThrow("Temporary rename failure");
    await held.started;
    const visible = await service.list();
    const saving = service.save(discussion.id, [message], "after failed deletion");
    // Register the handler before releasing the gate, including on the old implementation.
    const saved = Promise.allSettled([saving]);
    held.release(); await failure;
    expect(visible.map((item) => item.id)).toEqual([discussion.id]);
    expect((await saved)[0]?.status).toBe("fulfilled");
    expect((await open().list())[0]).toMatchObject({ messages: [message], draft: "after failed deletion" });
  });

  it("does not expose a discussion whose initial save failed", async () => {
    await mkdir(join(root, "voice-discussions.json.tmp"));
    await expect(service.create()).rejects.toThrow();
    expect(await service.list()).toEqual([]);
    await rm(join(root, "voice-discussions.json.tmp"), { recursive: true });
    await service.create(); expect(await open().list()).toHaveLength(1);
  });

  it("merges stale desktop history without dropping a phone message or its retry identity", async () => {
    const discussion = await service.create();
    const base = structuredClone(discussion);
    await service.save(discussion.id, [message], "");
    const desktop = { ...message, id: "desktop-message", text: "Desktop message" };
    await service.save(discussion.id, [desktop], "new desktop draft", [], base);
    const saved = (await open().list())[0]!;
    expect(saved.messages.map((item) => item.id)).toEqual([message.id, desktop.id]);
    expect(saved.draft).toBe("new desktop draft");
  });

  it("rejects conflicting edits atomically, while retaining unrelated remote edits", async () => {
    const discussion = await service.create();
    await service.save(discussion.id, [message], "initial");
    const base = structuredClone((await service.list())[0]!);
    const remote = { ...message, text: "Remote correction" };
    await service.save(discussion.id, [remote], "remote draft", [], base);
    const before = await disk();
    await expect(service.save(discussion.id, [{ ...message, text: "Conflicting correction" }], "local draft", [], base)).rejects.toThrow("其他窗口");
    expect(await disk()).toEqual(before);
    // An unchanged field from an old window must not undo the newer value.
    await service.save(discussion.id, [...base.messages, { ...message, id: "independent" }], base.draft, [], base);
    expect((await open().list())[0]).toMatchObject({ draft: "remote draft", messages: [remote, { ...message, id: "independent" }] });
  });

  it("appends atomically, preserves the desktop draft and queue, and rejects simultaneous duplicate IDs", async () => {
    const discussion = await service.create();
    const queue = [{ id: "q", text: "Desktop queued", createdAt: 1, status: "queued", settings: { backend: "codex", voice: "vivian", playback: "steady" } }];
    await service.save(discussion.id, [], "Desktop draft", queue);
    const results = await Promise.allSettled([service.appendMessage(discussion.id, message), service.appendMessage(discussion.id, message)]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect((await open().list())[0]).toMatchObject({ draft: "Desktop draft", queue, messages: [message] });
    const before = await disk();
    await expect(service.save(discussion.id, [message, message], "changed", [])).rejects.toThrow("无效");
    expect(await disk()).toEqual(before);
  });

  it("rejects a stale queue edit without also committing its new message", async () => {
    const discussion = await service.create(); const base = structuredClone(discussion);
    const queue = [{ id: "q", text: "Other window", createdAt: 1, status: "queued", settings: { backend: "codex", voice: "vivian", playback: "steady" } }];
    await service.save(discussion.id, [], "", queue, base);
    await expect(service.save(discussion.id, [message], "", [{ ...queue[0], text: "Conflicting queue" }], base)).rejects.toThrow("其他窗口");
    expect((await open().list())[0]).toMatchObject({ messages: [], queue });
  });

  it("commits concurrent creations once and recovers the receipt before checking a removed source", async () => {
    const key = "a".repeat(64);
    const result = await Promise.all([service.createOnce(source, key), service.createOnce(source, key)]);
    expect(result[0].id).toBe(result[1].id); expect(await service.list()).toHaveLength(1);
    const saved = await disk(); expect(saved.version).toBe(2); expect(saved.creationReceipts).toHaveLength(1);
    const sessions = snapshot.hosts[0]!.sessions;
    snapshot.hosts[0]!.sessions = [];
    try { expect((await open().createOnce(source, key)).id).toBe(result[0].id); }
    finally { snapshot.hosts[0]!.sessions = sessions; }
    await expect(open().createOnce(undefined, key)).rejects.toThrow("不同讨论");
    expect(await disk()).toEqual(saved);
  });

  it("creates a standalone Mac project atomically and recovers it after the directory moves", async () => {
    const project = join(root, "本机 Project"); await mkdir(project);
    const key = "1".repeat(64);
    const held = await holdRename(true);
    const failed = expect(service.createProjectOnce(project, key)).rejects.toThrow("Temporary rename failure");
    await held.started; expect(await service.list()).toEqual([]); held.release(); await failed;
    const created = await Promise.all([service.createProjectOnce(project, key), service.createProjectOnce(project, key)]);
    expect(created[0].id).toBe(created[1].id);
    expect(created[0]).toMatchObject({ title: "本机 Project", context: { mode: "work", projectPath: await realpath(project), terminalSnapshot: "" } });
    expect(created[0].context.source).toBeUndefined();
    expect((await disk()).creationReceipts).toHaveLength(1);
    await rename(project, project + "-moved");
    const reopened = open(); expect((await reopened.createProjectOnce(project, key)).id).toBe(created[0].id);
    await expect(reopened.createOnce(undefined, key)).rejects.toThrow("不同讨论");
    await expect(reopened.createProjectOnce(project + "-moved", key)).rejects.toThrow("不同讨论");
    await reopened.delete(created[0].id);
    await expect(open().createProjectOnce(project, key)).rejects.toThrow("已删除");
  });

  it("rejects invalid or missing local project paths without creating a record or receipt", async () => {
    const key = "2".repeat(64);
    for (const path of [undefined, null, 42, "", " ", "~/project", "relative", "/", "///", "/tmp\nproject", "/" + "x".repeat(4096), join(root, "missing")]) {
      await expect(service.createProjectOnce(path, key)).rejects.toThrow();
    }
    expect(await service.list()).toEqual([]);
    await expect(disk()).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["delete", "clear"] as const)("retains creation tombstones after %s and restart", async (operation) => {
    const key = "b".repeat(64); const record = await service.createOnce(undefined, key);
    if (operation === "delete") await service.delete(record.id); else await service.clear();
    const reopened = open(); expect(await reopened.list()).toEqual([]);
    await expect(reopened.createOnce(undefined, key)).rejects.toThrow("已删除");
    expect(await reopened.list()).toEqual([]);
  });

  it("does not commit a receipt after failed rename, and upgrades legacy records without losing them", async () => {
    const legacy = await service.create(); const before = await disk(); expect(Array.isArray(before)).toBe(true);
    const reopened = open(); await reopened.list();
    const held = await holdRename(true); const creating = reopened.createOnce(undefined, "c".repeat(64));
    const rejected = expect(creating).rejects.toThrow("Temporary rename failure");
    await held.started; expect(await reopened.list()).toHaveLength(1); held.release(); await rejected;
    expect(await disk()).toEqual(before);
    const created = await reopened.createOnce(undefined, "c".repeat(64));
    expect((await open().list()).map((item) => item.id).sort()).toEqual([legacy.id, created.id].sort());
    expect((await open().createOnce(undefined, "c".repeat(64))).id).toBe(created.id);
  });

  it("refuses damaged or duplicate receipts without replacing the original bytes", async () => {
    await service.createOnce(undefined, "d".repeat(64));
    const saved = await disk(); saved.creationReceipts.push(saved.creationReceipts[0]);
    const bytes = JSON.stringify(saved); await writeFile(join(root, "voice-discussions.json"), bytes);
    await expect(open().createOnce(undefined, "e".repeat(64))).rejects.toThrow("回执损坏");
    expect(await readFile(join(root, "voice-discussions.json"), "utf8")).toBe(bytes);
  });
  it("atomically commits the phone origin, captured screen and receipt, then never binds a retry reader", async () => {
    const key = "f".repeat(64); const read = vi.fn(() => ({ text: "Original screen\nAPI_KEY=test-phone-secret", capturedAt: new Date().toISOString(), available: true }));
    const held = await holdRename(true);
    const creating = service.createFromPhoneTerminalOnce(source, "original-connection", key, read);
    const rejected = expect(creating).rejects.toThrow("Temporary rename failure");
    await held.started; expect(await service.list()).toHaveLength(0); held.release(); await rejected;
    expect(await open().list()).toHaveLength(0);
    const result = await service.createFromPhoneTerminalOnce(source, "original-connection", key, read);
    const stored = await disk(); expect(stored.creationReceipts).toHaveLength(1);
    expect(stored.discussions[0]).toMatchObject({ id: result.id, context: { terminalOrigin: "phone", terminalSnapshot: "Original screen\nAPI_KEY=[credential omitted]" } });
    const replacement = vi.fn(() => ({ text: "Do not bind me", capturedAt: new Date().toISOString(), available: true }));
    const restarted = open();
    const retry = await restarted.createFromPhoneTerminalOnce(source, "original-connection", key, replacement);
    expect(retry).toMatchObject({ id: result.id, context: { terminalStatus: "unavailable", terminalOrigin: "phone", terminalSnapshot: "Original screen\nAPI_KEY=[credential omitted]" } });
    expect(replacement).not.toHaveBeenCalled(); expect(await restarted.list()).toHaveLength(1);
    await expect(restarted.createFromPhoneTerminalOnce(source, "different-connection", key, replacement)).rejects.toThrow("不同讨论");
  });
});
