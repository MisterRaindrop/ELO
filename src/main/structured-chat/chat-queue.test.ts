import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import type { ChatImage } from "../../shared/structured-chat";
import { ChatMessageQueue, MAX_QUEUED_MESSAGES } from "./chat-queue";
import { DeliveryUnknownError, type ChatConnection, type ChatSink, type ChatTurnOutcome, type ConnectionLaunch } from "./connection";
import { StructuredChatService, type StructuredChatServiceOptions } from "./structured-chat-service";
import { StructuredChatLedger } from "./structured-chat-ledger";
import { StructuredChatStore } from "./structured-chat-store";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "moshi-chat-queue-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const localHost: HostRecord = {
  id: "local-mac",
  displayName: "This Mac",
  address: "127.0.0.1",
  sshPort: 22,
  username: "tester",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

class FakeConnection implements ChatConnection {
  ended = false;
  asyncTurnAcceptance = false;
  readonly sent: Array<{ text: string; images: readonly ChatImage[] }> = [];
  onSend?: (text: string) => void | "steer" | Promise<void | "steer">;
  closed = false;

  constructor(readonly launch: ConnectionLaunch, readonly sink: ChatSink) {
    sink.activity("idle");
  }

  async send(text: string, images: readonly ChatImage[]): Promise<void | "steer"> {
    this.sent.push({ text, images });
    this.sink.activity("working");
    return await this.onSend?.(text);
  }

  async interrupt(): Promise<void> {
    this.sink.activity("idle");
    this.sink.turnEnded?.({ kind: "interrupted" });
  }

  finishTurn(outcome: ChatTurnOutcome = { kind: "completed" }): void {
    this.sink.activity("idle");
    this.sink.turnEnded?.(outcome);
  }

  close(): void {
    if (this.ended) return;
    this.closed = true;
    this.ended = true;
    this.sink.ended(undefined);
  }

  kill(): void {
    this.close();
  }
}

describe("ChatMessageQueue", () => {
  it("supports FIFO enqueue/shift, reorder, in-place edit, remove, combineAll, and pause/resume", () => {
    let tick = 1_000;
    const queue = new ChatMessageQueue(() => new Date(tick++));
    const a = queue.enqueue("first");
    const b = queue.enqueue("second", [{ name: "a.png", mimeType: "image/png", data: "AA==" }]);
    const c = queue.enqueue("third");

    expect(queue.size).toBe(3);
    expect(queue.snapshot()).toEqual([
      { id: a.id, text: "first", imageCount: 0, createdAt: a.createdAt },
      { id: b.id, text: "second", imageCount: 1, createdAt: b.createdAt },
      { id: c.id, text: "third", imageCount: 0, createdAt: c.createdAt },
    ]);

    expect(queue.reorder(c.id, 0)).toBe(true);
    expect(queue.items.map((item) => item.text)).toEqual(["third", "first", "second"]);

    expect(queue.edit(a.id, "first edited")?.text).toBe("first edited");
    expect(() => queue.edit(c.id, "   ")).toThrow("请输入消息");
    expect(queue.edit(b.id, "")?.text).toBe(""); // allowed because b has an attached image

    expect(queue.remove(c.id)?.id).toBe(c.id);
    expect(queue.items.map((item) => item.id)).toEqual([a.id, b.id]);

    queue.pause("上一轮出错");
    expect(queue.isPaused).toBe(true);
    expect(queue.pauseReason).toBe("上一轮出错");
    expect(queue.shift()).toBeUndefined();
    expect(queue.shift({ ignorePause: true })?.id).toBe(a.id);

    queue.resume();
    expect(queue.isPaused).toBe(false);
    expect(queue.pauseReason).toBeUndefined();

    queue.enqueue("fourth");
    const combined = queue.combineAll();
    expect(combined).toEqual({
      text: "fourth",
      images: [{ name: "a.png", mimeType: "image/png", data: "AA==" }],
      count: 2,
    });
    expect(queue.isEmpty).toBe(true);
  });

  it("enforces MAX_QUEUED_MESSAGES", () => {
    const queue = new ChatMessageQueue();
    for (let i = 0; i < MAX_QUEUED_MESSAGES; i += 1) {
      queue.enqueue(`msg ${i}`);
    }
    expect(() => queue.enqueue("overflow")).toThrow("队列已满");
  });
});

describe("StructuredChatService queue, checkpoints, and auto-failover", () => {
  function setup(options: {
    ledger?: StructuredChatLedger;
    dir?: string;
    checkpoints?: StructuredChatServiceOptions["checkpoints"];
    accountFailover?: StructuredChatServiceOptions["accountFailover"];
  } = {}) {
    const dir = options.dir ?? tempDir();
    const store = new StructuredChatStore({ dataDirectory: dir });
    const connections: FakeConnection[] = [];
    const service = new StructuredChatService({
      store, ledger: options.ledger,
      host: async (id) => (id === localHost.id ? localHost : undefined),
      isLocal: () => true,
      records: { run: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })) },
      localEnvironment: async () => ({ PATH: "/usr/bin" }),
      findExecutable: async () => "/usr/bin/true",
      activeAccountId: async () => "system",
      accountEnv: async (_agent, _host, accountId) =>
        accountId && accountId !== "system" ? { env: { CODEX_HOME: `/tmp/profiles/${accountId}` }, unset: [] } : undefined,
      connect: (_agent, launch, sink) => {
        const conn = new FakeConnection(launch, sink);
        connections.push(conn);
        return conn;
      },
      patchIntervalMs: 0,
      runtimeSettings: () => ({ idleStopMinutes: 0, inheritShellEnvironment: true, autoName: true, queueFollowUps: true }),
      ...(options.checkpoints ? { checkpoints: options.checkpoints } : {}),
      ...(options.accountFailover ? { accountFailover: options.accountFailover } : {}),
    });
    return { dir, store, service, connections };
  }

  const images = [{ name: "queued.png", mimeType: "image/png", data: "AA==" }];

  it.each(["mark", "send"])("keeps B and its image when A ends during B's %s and B then fails", async (point) => {
    const ledger = new StructuredChatLedger(":memory:");
    const { dir, service, connections, store } = setup({ ledger });
    try {
      const { chat } = await service.create({ hostId: localHost.id, directory: dir, agent: "codex", prompt: "A" });
      const chatId = chat.id;
      const a = ledger.getLatestUnfinishedSubmission(chatId)!;
      await service.send({ chatId, text: "B", images });
      const id = ledger.loadQueue(chatId).items[0].id;
      const fail = (): never => {
        connections[0].finishTurn();
        throw new Error("refused");
      };
      if (point === "mark") vi.spyOn(store, "update").mockImplementationOnce(fail);
      else connections[0].onSend = fail;
      await expect(service.queueSteer({ chatId, id })).rejects.toThrow("refused");
      expect(ledger.getSubmission(chatId, a.clientMessageId)?.status).toBe("completed");
      expect(ledger.getSubmission(chatId, id)?.status).toBe("rejected");
      expect(ledger.loadQueue(chatId)).toMatchObject({ paused: true, items: [{ id, text: "B", images }] });
      expect((await service.snapshot({ chatId })).snapshot.queuedMessages).toMatchObject([{ id, imageCount: 1 }]);
    } finally {
      await service.closeAll(0);
      ledger.close();
    }
  });

  it.each(["claude", "antigravity"] as const)("keeps %s input until confirmed and ignores late events from a rejected attempt", async (agent) => {
    const ledger = new StructuredChatLedger(":memory:");
    const { dir, service, connections } = setup({ ledger });
    try {
      const { chat } = await service.create({ hostId: localHost.id, directory: dir, agent, prompt: "A" });
      const chatId = chat.id;
      const connection = connections[0];
      connection.asyncTurnAcceptance = true;
      await service.send({ chatId, text: "B", images });
      const id = ledger.loadQueue(chatId).items[0].id;
      connection.finishTurn({ kind: "interrupted" });
      await service.queueSteer({ chatId, id });
      expect(ledger.getSubmission(chatId, id)?.status).toBe("sent_unknown");
      expect(ledger.loadQueue(chatId).items).toMatchObject([{ id, text: "B", images }]);
      await expect(service.queueRemove({ chatId, id })).rejects.toThrow("正在发送");
      connection.sink.activity("idle");
      connection.sink.turnEnded?.({ kind: "failed", message: "refused" }, 2);
      expect(ledger.getSubmission(chatId, id)?.status).toBe("rejected");
      expect(ledger.loadQueue(chatId)).toMatchObject({ paused: true, items: [{ id, text: "B", images }] });
      await service.queueEdit({ chatId, id, text: "B edited" });
      await service.recover({ chatId });
      connection.sink.turnAccepted?.(2);
      connection.sink.turnEnded?.({ kind: "completed" }, 2);
      expect(connection.sent.at(-1)).toEqual({ text: "B edited", images });
      expect(ledger.getSubmission(chatId, id)).toMatchObject({ status: "sent_unknown", displayText: "B edited" });
      expect(ledger.loadQueue(chatId).items).toMatchObject([{ id, text: "B edited", images }]);
      connection.sink.turnAccepted?.(3);
      expect(ledger.getSubmission(chatId, id)?.status).toBe("accepted");
      expect(ledger.loadQueue(chatId).items).toHaveLength(0);
      expect(ledger.db.prepare("SELECT count(*) n FROM chat_attachments").get()?.n).toBe(0);
      connection.sink.turnEnded?.({ kind: "failed", message: "turn failed after acceptance" }, 3);
      expect(ledger.getSubmission(chatId, id)?.status).toBe("completed");
    } finally {
      await service.closeAll(0);
      ledger.close();
    }
  });

  it.each(["interrupted", "timeout"])("does not replay a queued message with an uncertain %s outcome", async (reason) => {
    const ledger = new StructuredChatLedger(":memory:");
    const { dir, service, connections } = setup({ ledger });
    try {
      const { chat } = await service.create({ hostId: localHost.id, directory: dir, agent: "claude", prompt: "A" });
      const chatId = chat.id;
      const connection = connections[0];
      connection.asyncTurnAcceptance = true;
      await service.send({ chatId, text: "B", images });
      const id = ledger.loadQueue(chatId).items[0].id;
      connection.finishTurn({ kind: "interrupted" });
      if (reason === "timeout") {
        connection.onSend = () => { throw new DeliveryUnknownError("timeout"); };
        await expect(service.queueSteer({ chatId, id })).rejects.toThrow("timeout");
      } else {
        await service.queueSteer({ chatId, id });
        connection.finishTurn({ kind: "interrupted" });
      }
      expect(ledger.loadQueue(chatId)).toMatchObject({ paused: true, items: [{ id, images }] });
      expect(ledger.getSubmission(chatId, id)?.status).toBe("sent_unknown");
      await expect(service.queueSendAll({ chatId })).rejects.toThrow("送达状态未知");
      expect(connection.sent).toHaveLength(2);
    } finally {
      await service.closeAll(0);
      ledger.close();
    }
  });

  it("allows a fresh queue to drain after closing an empty chat and explicitly sending again", async () => {
    const { dir, service, connections } = setup();
    try {
      const { chat } = await service.create({ hostId: localHost.id, directory: dir, agent: "codex", prompt: "A" });
      const chatId = chat.id;
      connections[0].finishTurn();
      await service.close({ chatId, forget: false });
      await service.send({ chatId, text: "B" });
      await service.send({ chatId, text: "C" });
      connections[1].finishTurn();
      await vi.waitFor(() => expect(connections[1].sent.map((item) => item.text)).toEqual(["B", "C"]));
    } finally {
      await service.closeAll(0);
    }
  });

  it.each([1, 2])("pauses unconfirmed input across restart and blocks combining %i source item(s)", async (count) => {
    const ledger = new StructuredChatLedger(":memory:");
    const { dir, service, connections } = setup({ ledger });
    const { chat } = await service.create({ hostId: localHost.id, directory: dir, agent: "claude", prompt: "A" });
    const chatId = chat.id;
    connections[0].asyncTurnAcceptance = true;
    if (count === 2) await service.send({ chatId, text: "safe" });
    await service.send({ chatId, text: "B", images });
    const original = ledger.loadQueue(chatId).items;
    const id = original.at(-1)!.id;
    await service.queueSteer({ chatId, id });
    await service.closeAll(0);
    const restarted = setup({ ledger, dir });
    try {
      expect(await restarted.service.resumeAfterRestart()).toBe(0);
      expect((await restarted.service.snapshot({ chatId })).snapshot).toMatchObject({
        queuePaused: true, pendingSubmission: { clientMessageId: id, status: "sent_unknown", text: "B" },
      });
      await expect(restarted.service.queueSteer({ chatId, id })).rejects.toThrow("送达状态未知");
      await expect(restarted.service.queueSendAll({ chatId })).rejects.toThrow("送达状态未知");
      await expect(restarted.service.queueEdit({ chatId, id, text: "new" })).rejects.toThrow("送达状态未知");
      await expect(restarted.service.queueResume({ chatId })).rejects.toThrow("送达状态未知");
      expect(ledger.loadQueue(chatId).items).toEqual(original);
      expect(restarted.connections).toHaveLength(0);
    } finally {
      await restarted.service.closeAll(0);
      ledger.close();
    }
  });

  it("retries storage after an explicit close without reconnecting until the user resumes", async () => {
    const ledger = new StructuredChatLedger(":memory:");
    const { dir, service, connections } = setup({ ledger });
    const { chat } = await service.create({ hostId: localHost.id, directory: dir, agent: "codex", prompt: "A" });
    const chatId = chat.id;
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      vi.spyOn(ledger, "updateQueueState").mockImplementationOnce(() => { throw new Error("disk full"); });
      await service.send({ chatId, text: "B", images });
      connections[0].finishTurn();
      await service.close({ chatId, forget: false });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(ledger.loadQueue(chatId)).toMatchObject({ paused: true, items: [{ text: "B", images }] });
      expect(ledger.getState(chatId)?.stopReason).toBe("user_closed");
      expect(connections).toHaveLength(1);
      expect(connections[0].sent).toHaveLength(1);
      vi.useRealTimers();
      await service.queueResume({ chatId });
      await vi.waitFor(() => expect(connections[1]?.sent).toEqual([{ text: "B", images }]));
      expect(ledger.loadQueue(chatId).items).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      error.mockRestore();
      await service.closeAll(0);
      ledger.close();
    }
  });

  it("rolls queue writes back on failure, surfaces the unsaved state, and retries once storage recovers", async () => {
    const ledger = new StructuredChatLedger(":memory:");
    const { dir, service } = setup({ ledger });
    const { chat } = await service.create({ hostId: localHost.id, directory: dir, agent: "codex", prompt: "working" });
    const chatId = chat.id;
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      vi.spyOn(ledger, "updateQueueState").mockImplementationOnce(() => { throw new Error("disk full"); });
      const images = [{ name: "a", mimeType: "image/png", data: "AA==" }];
      await service.send({ chatId, text: "queued", images });
      expect(error).toHaveBeenCalledWith("聊天队列保存失败", chatId, expect.any(Error));
      expect(ledger.loadQueue(chatId).items).toHaveLength(0);
      expect(ledger.db.prepare("SELECT count(*) n FROM chat_attachments").get()?.n).toBe(0);
      expect((await service.snapshot({ chatId })).snapshot).toMatchObject({
        queuePaused: true, queuePauseReason: expect.stringContaining("重试"), queuedMessages: [{ text: "queued" }],
      });
      await expect(service.queueResume({ chatId })).rejects.toThrow("队列尚未保存");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(ledger.loadQueue(chatId)).toMatchObject({ paused: false, items: [{ text: "queued", images }] });
      expect((await service.snapshot({ chatId })).snapshot.queuePaused).toBeUndefined();
    } finally {
      vi.useRealTimers();
      error.mockRestore();
      await service.closeAll(0);
      ledger.close();
    }
  });

  it("commits dequeue with acceptance and does not resend when a late completion arrives during retry", async () => {
    const ledger = new StructuredChatLedger(":memory:");
    const { dir, service, connections } = setup({ ledger });
    const { chat } = await service.create({ hostId: localHost.id, directory: dir, agent: "codex", prompt: "working" });
    const chatId = chat.id;
    await service.send({ chatId, text: "queued" });
    const id = ledger.loadQueue(chatId).items[0].id;
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    try {
      vi.spyOn(ledger, "removeItem").mockImplementationOnce(() => { throw new Error("disk full"); });
      connections[0].onSend = () => "steer";
      await service.queueSteer({ chatId, id });
      expect(ledger.getSubmission(chatId, id)?.status).toBe("sent_unknown");
      expect(ledger.loadQueue(chatId).items).toHaveLength(1);
      connections[0].finishTurn();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(ledger.getSubmission(chatId, id)?.status).toBe("completed");
      expect(ledger.loadQueue(chatId).items).toHaveLength(0);
      expect(connections[0].sent.map((entry) => entry.text)).toEqual(["working", "queued"]);
    } finally {
      vi.useRealTimers();
      error.mockRestore();
      await service.closeAll(0);
      ledger.close();
    }
  });

  it("delivers queued files and inline images together after restart, edit and send-all", async () => {
    const first = setup();
    const { chat } = await first.service.create({ hostId: localHost.id, directory: first.dir, agent: "codex", prompt: "working" });
    const chatId = chat.id;
    const file = { id: "image", kind: "image", category: "image", sizeBytes: 2, name: "queued.png", hostPath: "/img/queued.png" };
    const pdf = { id: "doc", kind: "document", category: "pdf", sizeBytes: 3, name: "note.pdf", hostPath: "/docs/note.pdf" };
    await first.service.send({ chatId, images, attachments: [file] });
    await first.service.send({ chatId, text: "update", attachments: [pdf] });
    await first.service.closeAll(0);
    const { service, connections } = setup({ dir: first.dir });
    try {
      const { snapshot } = await service.snapshot({ chatId });
      expect(snapshot.queuedMessages).toMatchObject([
        { imageCount: 1, attachmentCount: 1, text: "" }, { imageCount: 0, attachmentCount: 1, text: "update" },
      ]);
      await service.queueEdit({ chatId, id: snapshot.queuedMessages![1].id, text: "read" });
      await service.queueSendAll({ chatId });
      expect(connections[0].sent[0].images).toEqual(images);
      expect(connections[0].sent[0].text).toMatch(/^read\n\n<elo_attachments>.*queued.png.*note.pdf.*<\/elo_attachments>$/su);
      expect((await service.snapshot({ chatId })).snapshot.events.find((row) => row.kind === "user" && row.text === "read"))
        .toMatchObject({ attachments: [file, pdf] });
    } finally {
      await service.closeAll(0);
    }
  });

  it("keeps a rejected steer at the front and merges its images in the resulting FIFO order", async () => {
    const ledger = new StructuredChatLedger(":memory:");
    const { dir, service, connections } = setup({ ledger });
    const { chat } = await service.create({ hostId: localHost.id, directory: dir, agent: "codex", prompt: "working" });
    const chatId = chat.id;
    try {
      const a = { name: "a", mimeType: "image/png", data: "AA==" };
      const b = { ...a, name: "b" };
      await service.send({ chatId, text: "first", images: [a] });
      await service.send({ chatId, text: "second", images: [b] });
      const id = ledger.loadQueue(chatId).items[1].id;
      connections[0].onSend = () => { throw new Error("failed"); };
      await expect(service.queueSteer({ chatId, id })).rejects.toThrow("failed");
      expect(ledger.loadQueue(chatId)).toMatchObject({ paused: true, items: [{ id, images: [b] }, { images: [a] }] });
      connections[0].onSend = () => "steer";
      await service.queueSendAll({ chatId });
      expect(connections[0].sent.at(-1)).toEqual({ text: "second\n\nfirst", images: [b, a] });
      expect(ledger.loadQueue(chatId)).toEqual({ paused: false, items: [] });
      expect(ledger.db.prepare("SELECT count(*) n FROM chat_attachments").get()?.n).toBe(0);
    } finally {
      await service.closeAll(0);
      ledger.close();
    }
  });

  it("queues messages while working, drains FIFO on completion, and pauses on failure", async () => {
    const { dir, service, connections } = setup();
    const { chat } = await service.create({ hostId: localHost.id, directory: dir, agent: "codex", prompt: "turn 1" });
    expect(connections).toHaveLength(1);
    expect(connections[0]!.sent.map((m) => m.text)).toEqual(["turn 1"]);

    // While working, default queueFollowUps=true enqueues messages instead of steering.
    await service.send({ chatId: chat.id, text: "queued 1" });
    await service.send({ chatId: chat.id, text: "queued 2" });
    let snap = (await service.snapshot({ chatId: chat.id })).snapshot;
    expect(snap.queuedMessages?.map((m) => m.text)).toEqual(["queued 1", "queued 2"]);
    expect(snap.supportsSteer).toBe(true);
    expect(connections[0]!.sent).toHaveLength(1);

    // Reorder & edit queued items.
    const secondId = snap.queuedMessages![1]!.id;
    await service.queueReorder({ chatId: chat.id, id: secondId, toIndex: 0 });
    await service.queueEdit({ chatId: chat.id, id: secondId, text: "queued 2 edited" });
    snap = (await service.snapshot({ chatId: chat.id })).snapshot;
    expect(snap.queuedMessages?.map((m) => m.text)).toEqual(["queued 2 edited", "queued 1"]);

    // Completing turn 1 automatically drains FIFO ("queued 2 edited").
    connections[0]!.finishTurn({ kind: "completed" });
    await vi.waitFor(() => expect(connections[0]!.sent.map((m) => m.text)).toEqual(["turn 1", "queued 2 edited"]));

    // Failure auto-pauses the remaining queue ("queued 1") so it doesn't run into a broken turn.
    connections[0]!.finishTurn({ kind: "failed", message: "boom" });
    snap = (await service.snapshot({ chatId: chat.id })).snapshot;
    expect(snap.queuePaused).toBe(true);
    expect(snap.queuedMessages?.map((m) => m.text)).toEqual(["queued 1"]);
    expect(connections[0]!.sent).toHaveLength(2);

    // Resuming drains the paused item immediately since the chat is idle.
    await service.queueResume({ chatId: chat.id });
    await vi.waitFor(() => expect(connections[0]!.sent.map((m) => m.text)).toEqual(["turn 1", "queued 2 edited", "queued 1"]));
    await service.closeAll(0);
  });

  it("allows direct steer on Codex when mode is steer or queueFollowUps is false", async () => {
    const { dir, service, connections } = setup();
    const { chat } = await service.create({ hostId: localHost.id, directory: dir, agent: "codex", prompt: "turn 1" });
    connections[0]!.onSend = () => "steer";

    await service.send({ chatId: chat.id, text: "steer msg", mode: "steer" });
    expect(connections[0]!.sent.map((m) => m.text)).toEqual(["turn 1", "steer msg"]);
    const snap = (await service.snapshot({ chatId: chat.id })).snapshot;
    expect(snap.queuedMessages).toBeUndefined();
    await service.closeAll(0);
  });

  it("captures shadow checkpoints best-effort before each user turn without failing non-git sends", async () => {
    const createCheckpoint = vi.fn()
      .mockResolvedValueOnce({ checkpoint: { id: "cp-1", sessionId: "s", hostId: "local-mac", directory: "/tmp", repositoryRoot: "/tmp", label: "t", createdAt: 1, treeHash: "a".repeat(40), branch: "main", summary: "0 files modified" } })
      .mockRejectedValueOnce(new Error("not a git repository"));

    const { dir, store, service, connections } = setup({ checkpoints: { create: createCheckpoint } });
    const { chat } = await service.create({ hostId: localHost.id, directory: dir, agent: "codex", prompt: "turn with git" });
    let snap = (await service.snapshot({ chatId: chat.id })).snapshot;
    const firstUser = snap.events.find((e) => e.kind === "user");
    expect(firstUser?.checkpointId).toBe("cp-1");
    const savedSidecar = await store.readTurnCheckpoints(chat.id);
    expect(savedSidecar[0]?.checkpointId).toBe("cp-1");

    // Second turn fails checkpoint capture (non-git folder), yet send succeeds normally.
    connections[0]!.finishTurn({ kind: "completed" });
    await service.send({ chatId: chat.id, text: "turn without git" });
    snap = (await service.snapshot({ chatId: chat.id })).snapshot;
    const users = snap.events.filter((e) => e.kind === "user");
    expect(users).toHaveLength(2);
    expect(users[1]!.checkpointId).toBeUndefined();
    await service.closeAll(0);
  });

  it("auto-fails over to an alternate account on usage_limit, re-pins accountId, and falls back when exhausted", async () => {
    const accountFailover = vi.fn()
      .mockResolvedValueOnce({ accountId: "work-2", label: "Work Account 2" })
      .mockResolvedValueOnce(undefined);

    const { dir, store, service, connections } = setup({ accountFailover });
    const { chat } = await service.create({ hostId: localHost.id, directory: dir, agent: "codex", prompt: "implement feature" });
    connections[0]!.sink.session("thread-old-123456");

    // Hit usage limit on system account -> switches to work-2!
    connections[0]!.finishTurn({ kind: "usage_limit", message: "rate limited", resetsAt: Date.now() + 60_000 });
    await vi.waitFor(() => expect(connections).toHaveLength(2));

    expect(connections[0]!.closed).toBe(true);
    expect(connections[1]!.launch.env?.CODEX_HOME).toBe("/tmp/profiles/work-2");
    expect(connections[1]!.launch.resume).toBeUndefined();
    expect(connections[1]!.sent[0]?.text).toContain("Handoff Compaction");

    const updatedRecord = await store.get(chat.id);
    expect(updatedRecord?.accountId).toBe("work-2");
    const snap = (await service.snapshot({ chatId: chat.id })).snapshot;
    expect(snap.events.some((e) => e.kind === "notice" && e.text.includes("Work Account 2"))).toBe(true);

    // Hit usage limit on work-2 with no remaining healthy accounts -> falls back to recovery bar.
    connections[1]!.finishTurn({ kind: "usage_limit", message: "rate limited again", resetsAt: Date.now() + 60_000 });
    await vi.waitFor(async () => {
      const nextSnap = (await service.snapshot({ chatId: chat.id })).snapshot;
      expect(nextSnap.recovery?.kind).toBe("usage_limit");
    });
    await service.closeAll(0);
  });

  it("combineAll preserves all 30 images at limit and rejects 31 images without dropping queued entries", async () => {
    const { ChatMessageQueue } = await import("./chat-queue");
    const makeImg = (i: number) => ({ name: `img-${i}.png`, mimeType: "image/png", data: Buffer.from(`img-${i}`).toString("base64") });

    // Boundary 30 images (16 + 14): succeeds with all 30 preserved.
    const okQueue = new ChatMessageQueue();
    okQueue.enqueue("first", Array.from({ length: 16 }, (_, i) => makeImg(i)));
    okQueue.enqueue("second", Array.from({ length: 14 }, (_, i) => makeImg(16 + i)));
    const combined = okQueue.combineAll();
    expect(combined?.images).toHaveLength(30);
    expect(okQueue.items).toHaveLength(0);

    // Boundary 31 images (16 + 15): rejects and leaves original queue untouched.
    const overflowQueue = new ChatMessageQueue();
    overflowQueue.enqueue("first", Array.from({ length: 16 }, (_, i) => makeImg(i)));
    overflowQueue.enqueue("second", Array.from({ length: 15 }, (_, i) => makeImg(16 + i)));
    expect(() => overflowQueue.combineAll()).toThrow(/31.*30|图片太多/);
    expect(overflowQueue.items).toHaveLength(2);
    expect(overflowQueue.items[0]!.images).toHaveLength(16);
    expect(overflowQueue.items[1]!.images).toHaveLength(15);
  });
});

describe("persistent queued file metadata", () => {
  const file = { id: "pdf", name: "doc.pdf", kind: "document", category: "pdf", sizeBytes: 42, hostPath: "/docs/doc.pdf" } as const;
  it("loads only metadata across restart and keeps it through edit, reorder and combine", () => {
    const path = join(tempDir(), "ledger.sqlite");
    const ledger = new StructuredChatLedger(path);
    const queue = new ChatMessageQueue();
    const extra = { ...file, data: "raw-original", inlineImage: { data: "image-original" } };
    const first = queue.enqueue("draft", [], undefined, [extra]);
    ledger.enqueueItem("chat", first);
    ledger.enqueueItem("chat", queue.enqueue("", [], undefined, [{ ...file, id: "2" }]));
    expect(ledger.db.prepare("SELECT count(*) n FROM chat_attachments").get()?.n).toBe(0);
    expect(ledger.db.prepare("SELECT attachments_json FROM chat_queue_items WHERE id=?").get(first.id)?.attachments_json).toBe(JSON.stringify(first.attachments));
    ledger.close();
    const restored = new StructuredChatLedger(path);
    try {
      const items = restored.loadQueue("chat").items;
      expect(items[0].attachments).toEqual([file]);
      queue.restore(items, false);
      expect(queue.snapshot()[0]).toMatchObject({ imageCount: 0, attachmentCount: 1 });
      expect(queue.edit(first.id, "")?.text).toBe("");
      queue.reorder(first.id, 1);
      restored.moveItem("chat", first.id, 1);
      const combined = queue.combineAll()!;
      expect(combined.attachments?.map(({ id }) => id)).toEqual(["2", "pdf"]);
      const item = queue.enqueue(combined.text, combined.images, combined.target, combined.attachments);
      restored.combineItems("chat", item);
      expect(restored.loadQueue("chat").items[0].attachments).toEqual(combined.attachments);
    } finally {
      restored.close();
    }
  });
  it("does not drain an oversized combined selection", () => {
    const queue = new ChatMessageQueue();
    queue.enqueue("", [], undefined, Array(30).fill(file));
    queue.enqueue("", [], undefined, [file]);
    expect(() => queue.combineAll()).toThrow("30");
    expect(queue.size).toBe(2);
  });
});
