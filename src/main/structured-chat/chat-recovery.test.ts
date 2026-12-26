import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { ChatImage, StructuredChatPatch } from "../../shared/structured-chat";
import type { RemoteCommandRunner } from "../remote";
import { CHAT_CONTINUE_TEXT, usageLimitContinueAt, USAGE_LIMIT_MARGIN_MS } from "./chat-recovery";
import type { ChatConnection, ChatSink, ConnectionLaunch } from "./connection";
import { StructuredChatService } from "./structured-chat-service";
import { sanitizeStructuredChat, StructuredChatStore } from "./structured-chat-store";

const BOX = { id: "box", displayName: "Box", address: "10.0.0.2", sshPort: 22, username: "dev" } as HostRecord;
const directories: string[] = [];
const stores: StructuredChatStore[] = [];
afterEach(async () => {
  vi.useRealTimers();
  // Marks are written in the background; the store's queue is drained before its directory goes.
  await Promise.all(stores.splice(0).map((store) => store.list().catch(() => undefined)));
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

class FakeConnection implements ChatConnection {
  ended = false;
  readonly sent: string[] = [];
  /** Runs as the message is taken, before send returns (a turn's end read in the same chunk); "steer" joins the running turn. */
  onSend?: (text: string) => void | "steer" | Promise<void | "steer">;
  constructor(readonly launch: ConnectionLaunch, readonly sink: ChatSink) {
    sink.activity("idle");
  }
  async send(text: string, _images: readonly ChatImage[]): Promise<void | "steer"> {
    if (this.ended) throw new Error("已停止");
    this.sent.push(text);
    this.sink.activity("working");
    return await this.onSend?.(text);
  }
  async interrupt(): Promise<void> {}
  close(): void { this.die(undefined); }
  kill(): void {}
  die(reason: string | undefined): void {
    this.ended = true;
    this.sink.ended(reason);
  }
  end(outcome: Parameters<NonNullable<ChatSink["turnEnded"]>>[0]): void {
    this.sink.turnEnded?.(outcome);
    this.sink.activity("idle");
  }
}

async function setup(settings = { resumeWorkOnRestart: true, autoContinueAfterUsageLimit: true }, now = () => new Date()) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-chat-recovery-"));
  directories.push(dataDirectory);
  const store = new StructuredChatStore({ dataDirectory });
  stores.push(store);
  const connections: FakeConnection[] = [];
  const patches: StructuredChatPatch[] = [];
  const records: RemoteCommandRunner = { run: async () => ({ stdout: JSON.stringify({ available: false, reason: "no record" }), stderr: "", exitCode: 0 }) };
  const current = { ...settings };
  const make = () => new StructuredChatService({
    store,
    host: async (id) => (id === BOX.id ? BOX : undefined),
    isLocal: () => false,
    records,
    publish: (patch) => patches.push(patch),
    localEnvironment: async () => ({}),
    findExecutable: async () => undefined,
    connect: (_agent, launch, sink) => {
      const connection = new FakeConnection(launch, sink);
      connections.push(connection);
      return connection;
    },
    patchIntervalMs: 1,
    now,
    recovery: () => current,
  });
  return { store, connections, patches, make, settings: current };
}

const recoveryOf = async (chats: StructuredChatService, chatId: string) => (await chats.snapshot({ chatId })).snapshot.recovery;
const noticesOf = async (chats: StructuredChatService, chatId: string) => (await chats.snapshot({ chatId })).snapshot.events.filter((event) => event.kind === "notice").map((event) => event.text);

describe("usage-limit continue time", () => {
  it("is a minute after a known reset, now when overdue, and none without a reset or a day late", () => {
    const now = Date.parse("2026-11-24T10:00:00Z");
    expect(usageLimitContinueAt(now + 3_600_000, now)).toBe(now + 3_600_000 + USAGE_LIMIT_MARGIN_MS);
    expect(usageLimitContinueAt(now - 3_600_000, now)).toBe(now);
    expect(usageLimitContinueAt(undefined, now)).toBeUndefined();
    expect(usageLimitContinueAt(now - 25 * 3_600_000, now)).toBeUndefined();
  });

  it("keeps the cut marks a chat record carries", () => {
    const record = sanitizeStructuredChat({ id: "c", hostId: "h", cwd: "/srv", agent: "codex", createdAt: "t", title: "x",
      turn: { startedAt: "2026-11-24T10:00:00Z", auto: true }, usageLimit: { at: "2026-11-24T10:00:00Z", resetsAt: "2026-11-24T11:00:00Z", cancelled: true } });
    expect(record?.turn).toEqual({ startedAt: "2026-11-24T10:00:00Z", auto: true });
    expect(record?.usageLimit).toEqual({ at: "2026-11-24T10:00:00Z", resetsAt: "2026-11-24T11:00:00Z", cancelled: true });
  });
});

describe("structured chats cut by a quit, crash or update", () => {
  it("defers only probing hosts, checks current marks, and never replays the same turn twice", async () => {
    const t = await setup();
    const turn = { startedAt: "2026-11-24T10:00:00Z" };
    const record = {
      hostId: "box", cwd: "/srv/app", agent: "codex" as const, title: "chat", turn, createdAt: turn.startedAt,
    };
    for (const id of ["continue", "handled", "deleted", "changed"]) await t.store.put({ ...record, id });
    await t.store.put({ ...record, hostId: "other", id: "other", turn: { ...turn, auto: true } });
    let ready!: () => void;
    const pending = new Promise<void>((resolve) => { ready = resolve; });
    const gate = vi.fn((hostId: string) => hostId === "box" ? pending : undefined);
    const restarted = t.make();
    expect(await restarted.resumeAfterRestart(gate)).toBe(0);
    expect(gate).toHaveBeenCalledTimes(2);
    expect(await recoveryOf(restarted, "other")).toMatchObject({ kind: "restart" });
    expect(t.connections).toHaveLength(0);
    await restarted.resumeAfterRestart(gate);
    await t.store.update("handled", ({ turn: _turn, ...rest }) => rest);
    await t.store.remove("deleted");
    await t.store.update("changed", (item) => ({ ...item, turn: { startedAt: "2026-11-25T10:00:00Z" } }));
    ready();
    await vi.waitFor(() => expect(t.connections[0]?.sent).toEqual([CHAT_CONTINUE_TEXT]));
    expect(t.connections).toHaveLength(1);
    expect((await t.store.get("continue"))?.turn?.auto).toBe(true);
    expect((await t.store.get("changed"))?.turn?.auto).toBeUndefined();
    await restarted.closeAll(0);
  });

  it("ignores late host probes after shutdown", async () => {
    const t = await setup();
    const first = t.make();
    await first.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "work" });
    await first.closeAll(0);
    let ready!: () => void;
    const pending = new Promise<void>((resolve) => { ready = resolve; });
    const restarted = t.make();
    await restarted.resumeAfterRestart(() => pending);
    const read = vi.spyOn(t.store, "get");
    await restarted.closeAll(0);
    ready();
    await pending;
    expect(read).not.toHaveBeenCalled();
    expect(t.connections).toHaveLength(1);
  });

  it("marks a running turn, keeps the mark through a quit, and continues it once after the restart", async () => {
    const t = await setup();
    const first = t.make();
    const { chat } = await first.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "修一下构建" });
    expect((await t.store.get(chat.id))?.turn).toBeDefined();
    await first.closeAll(0);
    expect((await t.store.get(chat.id))?.turn).toBeDefined();

    const second = t.make();
    expect(await second.resumeAfterRestart()).toBe(1);
    await vi.waitFor(() => expect(t.connections[1]?.sent).toEqual([CHAT_CONTINUE_TEXT]));
    expect(await noticesOf(second, chat.id)).toContainEqual(expect.stringContaining("已自动接着做（每次中断只自动继续一次）"));
    expect((await t.store.get(chat.id))?.turn).toEqual(expect.objectContaining({ auto: true }));

    // Moshi's own continue is cut again: offered, never continued by itself a second time.
    await second.closeAll(0);
    const third = t.make();
    expect(await third.resumeAfterRestart()).toBe(0);
    expect(t.connections).toHaveLength(2);
    expect(await recoveryOf(third, chat.id)).toMatchObject({ kind: "restart", action: "continue", text: expect.stringContaining("不再自动继续") });
    expect((await t.store.get(chat.id))?.turn).toBeUndefined();
    await third.recover({ chatId: chat.id });
    await vi.waitFor(() => expect(t.connections[2]?.sent).toEqual([CHAT_CONTINUE_TEXT]));
    expect(await recoveryOf(third, chat.id)).toBeUndefined();
  });

  it("offers the cut turn instead when 重启后继续工作 is off", async () => {
    const t = await setup({ resumeWorkOnRestart: false, autoContinueAfterUsageLimit: true });
    const first = t.make();
    const { chat } = await first.create({ hostId: "box", directory: "/srv/app", agent: "codex", prompt: "跑测试" });
    await first.closeAll(0);
    const second = t.make();
    expect(await second.resumeAfterRestart()).toBe(0);
    expect(t.connections).toHaveLength(1);
    expect(await recoveryOf(second, chat.id)).toEqual({ kind: "restart", action: "continue", text: "Moshi 上次退出时这一轮还没做完。" });
  });

  it("clears the mark when the turn ends, and offers 继续 when the Agent exits mid-turn", async () => {
    const t = await setup();
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "第一件" });
    t.connections[0].end({ kind: "completed" });
    await vi.waitFor(async () => expect((await t.store.get(chat.id))?.turn).toBeUndefined());
    await chats.send({ chatId: chat.id, text: "第二件" });
    t.connections[0].die("Claude Code 已结束：退出码 1");
    expect(await recoveryOf(chats, chat.id)).toMatchObject({ kind: "crashed", action: "continue", text: expect.stringContaining("Agent 在这一轮中途退出了") });
    await vi.waitFor(async () => expect((await t.store.get(chat.id))?.turn).toBeUndefined());
  });

  it("offers 重试 for a failed turn, which sends the last message again", async () => {
    const t = await setup();
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "写个脚本" });
    t.connections[0].end({ kind: "failed", message: "API Error: 529 overloaded" });
    expect(await recoveryOf(chats, chat.id)).toEqual({ kind: "failed", action: "retry", text: "这一轮出错了：API Error: 529 overloaded。" });
    await chats.recover({ chatId: chat.id });
    expect(t.connections[0].sent).toEqual(["写个脚本", "写个脚本"]);
    expect(await recoveryOf(chats, chat.id)).toBeUndefined();
  });
});

describe("a turn's mark follows the turn it belongs to", () => {
  it("is on disk before the Agent is told, with Moshi's own continue marked as such", async () => {
    const t = await setup();
    const first = t.make();
    const { chat } = await first.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "开始" });
    t.connections[0].end({ kind: "completed" });
    const onDisk: unknown[] = [];
    t.connections[0].onSend = () => {
      const saved = JSON.parse(readFileSync(t.store.filePath, "utf8")) as { chats: Array<{ id: string; turn?: unknown }> };
      onDisk.push(saved.chats.find((entry) => entry.id === chat.id)?.turn);
    };
    await first.send({ chatId: chat.id, text: "第二件" });
    expect(onDisk).toEqual([expect.objectContaining({ startedAt: expect.any(String) })]);
    // A limit whose reset is past: Moshi continues at once, and that send's mark says it is Moshi's own.
    t.connections[0].end({ kind: "usage_limit", message: "limit", resetsAt: Date.now() - 120_000 });
    await vi.waitFor(() => expect(onDisk).toHaveLength(2));
    expect(onDisk[1]).toEqual(expect.objectContaining({ auto: true }));
    await first.closeAll(0);
  });

  it("sends nothing when the mark cannot be saved, and says so in the chat", async () => {
    const t = await setup();
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "claude" });
    await vi.waitFor(() => expect(t.connections).toHaveLength(1));
    const update = vi.spyOn(t.store, "update").mockRejectedValueOnce(new Error("磁盘已满"));
    await expect(chats.send({ chatId: chat.id, text: "写文件" })).rejects.toThrow("Moshi 没能记下这一轮，消息没有发出：磁盘已满");
    expect(t.connections[0].sent).toEqual([]);
    expect(await noticesOf(chats, chat.id)).toContain("这条消息没有发出：Moshi 没能记下这一轮（磁盘已满）");
    update.mockRestore();
    expect((await t.store.get(chat.id))?.turn).toBeUndefined();
  });

  it("comes off when sends fail out of order, so a restart continues nothing that never started", async () => {
    const t = await setup();
    const first = t.make();
    const { chat } = await first.create({ hostId: "box", directory: "/srv/app", agent: "codex" });
    await vi.waitFor(() => expect(t.connections).toHaveLength(1));
    let failOlder!: (error: Error) => void;
    t.connections[0].onSend = (text) => text === "A"
      ? new Promise<void>((_resolve, reject) => { failOlder = reject; })
      : Promise.reject(new Error("积压太多"));
    const older = first.send({ chatId: chat.id, text: "A" }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(t.connections[0].sent).toEqual(["A"]));
    await expect(first.send({ chatId: chat.id, text: "B" })).rejects.toThrow("积压太多");
    expect((await t.store.get(chat.id))?.turn).toBeDefined();
    failOlder(new Error("连接断了"));
    expect(await older).toBeInstanceOf(Error);
    await t.store.list();
    expect((await t.store.get(chat.id))?.turn).toBeUndefined();
    await first.closeAll(0);
    expect(await t.make().resumeAfterRestart()).toBe(0);
  });

  it("is taken off when the turn ends before the send returns, so a restart continues nothing", async () => {
    const t = await setup();
    const first = t.make();
    const { chat } = await first.create({ hostId: "box", directory: "/srv/app", agent: "codex" });
    await vi.waitFor(() => expect(t.connections).toHaveLength(1));
    t.connections[0].onSend = () => t.connections[0].end({ kind: "completed" });
    await first.send({ chatId: chat.id, text: "很快就做完" });
    await t.store.list();
    expect((await t.store.get(chat.id))?.turn).toBeUndefined();
    await first.closeAll(0);
    expect(await t.make().resumeAfterRestart()).toBe(0);
  });

  it("stays while a steered message's turn still runs, and comes off when that turn ends", async () => {
    const t = await setup();
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex", prompt: "第一件" });
    t.connections[0].onSend = () => "steer";
    await chats.send({ chatId: chat.id, text: "顺便看下日志" });
    await t.store.list();
    expect((await t.store.get(chat.id))?.turn).toBeDefined();
    t.connections[0].end({ kind: "completed" });
    await t.store.list();
    expect((await t.store.get(chat.id))?.turn).toBeUndefined();
  });
});

describe("structured chats a usage limit stopped", () => {
  it("cancels a scheduled continue on explicit close, including across restart", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const t = await setup();
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "部署" });
    t.connections[0].end({ kind: "usage_limit", message: "limit", resetsAt: Date.now() + 60_000 });
    expect((await recoveryOf(chats, chat.id))?.continueAt).toBeDefined();
    await chats.close({ chatId: chat.id });
    await vi.advanceTimersByTimeAsync(120_000);
    await chats.closeAll(0);
    const restarted = t.make();
    expect(await restarted.resumeAfterRestart()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect((await recoveryOf(restarted, chat.id))?.continueAt).toBeUndefined();
    expect(t.connections).toHaveLength(1);
    await restarted.closeAll(0);
  });

  it("continues a cut automatically once: refused again, it waits for the user, after a restart too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-11-24T10:00:00Z"));
    const t = await setup();
    const first = t.make();
    const { chat } = await first.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "重构" });
    // The reset is already past: the continue is due at once, and the limit refuses it again.
    const resetsAt = Date.now() - 60_000;
    t.connections[0].onSend = (text) => {
      if (text === CHAT_CONTINUE_TEXT) t.connections[0].end({ kind: "usage_limit", message: "limit", resetsAt });
    };
    t.connections[0].end({ kind: "usage_limit", message: "limit", resetsAt });
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(t.connections[0].sent).toEqual(["重构", CHAT_CONTINUE_TEXT]));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(t.connections[0].sent).toEqual(["重构", CHAT_CONTINUE_TEXT]);
    const offered = await recoveryOf(first, chat.id);
    expect(offered?.continueAt).toBeUndefined();
    expect(offered?.text).toContain("不再自动继续");
    await t.store.list();
    expect((await t.store.get(chat.id))?.usageLimit?.autoSpent).toBe(true);
    await first.closeAll(0);
    const second = t.make();
    await second.resumeAfterRestart();
    expect((await recoveryOf(second, chat.id))?.continueAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(t.connections).toHaveLength(1);
    // The user's own 继续 is a fresh start: a later cut may be continued automatically again.
    await second.recover({ chatId: chat.id });
    await vi.waitFor(() => expect(t.connections[1]?.sent).toEqual([CHAT_CONTINUE_TEXT]));
    t.connections[1].end({ kind: "usage_limit", message: "limit", resetsAt: Date.now() + 60_000 });
    expect((await recoveryOf(second, chat.id))?.continueAt).toBeDefined();
    await second.closeAll(0);
  });

  it("sends only the user's message when its turn's mark is still being saved as the continue falls due", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const t = await setup();
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "重构" });
    t.connections[0].end({ kind: "usage_limit", message: "limit", resetsAt: Date.now() });
    expect((await recoveryOf(chats, chat.id))?.continueAt).toBeDefined();
    // The mark's write is slow: the continue falls due while it waits.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const update = t.store.update.bind(t.store);
    vi.spyOn(t.store, "update").mockImplementationOnce(async (...args) => {
      await gate;
      return update(...args);
    });
    const sending = chats.send({ chatId: chat.id, text: "别等了，接着做" });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    release();
    await sending;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.connections[0].sent).toEqual(["重构", "别等了，接着做"]);
    expect(await recoveryOf(chats, chat.id)).toBeUndefined();
  });

  it("offers the cut, without a time, when the user's message cannot be saved, and never continues it by itself", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const t = await setup();
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "迁移" });
    t.connections[0].end({ kind: "usage_limit", message: "limit", resetsAt: Date.now() });
    vi.spyOn(t.store, "update").mockRejectedValueOnce(new Error("磁盘已满"));
    await expect(chats.send({ chatId: chat.id, text: "继续吧" })).rejects.toThrow("磁盘已满");
    const offered = await recoveryOf(chats, chat.id);
    expect(offered).toMatchObject({ kind: "usage_limit", action: "continue" });
    expect(offered?.continueAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.connections[0].sent).toEqual(["迁移"]);
  });

  it("leaves no automatic continue armed when an earlier turn hits the limit while the user's message is being prepared", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const t = await setup();
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex", prompt: "A" });
    // B's mark is still being saved when A, still running, hits the limit.
    let release!: () => void;
    let saving = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const update = t.store.update.bind(t.store);
    vi.spyOn(t.store, "update").mockImplementationOnce(async (...args) => {
      saving = true;
      await gate;
      return update(...args);
    });
    const sending = chats.send({ chatId: chat.id, text: "B" });
    for (let tries = 0; tries < 50 && !saving; tries += 1) await vi.advanceTimersByTimeAsync(0);
    expect(saving).toBe(true);
    t.connections[0].end({ kind: "usage_limit", message: "limit", resetsAt: Date.now() });
    release();
    await sending;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // A continue would be on its way now: its mark's write is drained, then it would be sent.
    await t.store.list();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.connections[0].sent).toEqual(["A", "B"]);
    t.connections[0].end({ kind: "completed" });
    expect(await recoveryOf(chats, chat.id)).toBeUndefined();
    await t.store.list();
    expect((await t.store.get(chat.id))?.usageLimit).toBeUndefined();
  });

  it("keeps the cut the user's own message makes while it is being sent", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const t = await setup();
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex" });
    await vi.waitFor(() => expect(t.connections).toHaveLength(1));
    t.connections[0].onSend = () => t.connections[0].end({ kind: "usage_limit", message: "limit", resetsAt: Date.now() });
    await chats.send({ chatId: chat.id, text: "B" });
    expect((await recoveryOf(chats, chat.id))?.continueAt).toBeDefined();
    t.connections[0].onSend = undefined;
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await vi.waitFor(() => expect(t.connections[0].sent).toEqual(["B", CHAT_CONTINUE_TEXT]));
  });

  it("offers an earlier turn's held-back cut, without a time, when the user's message is refused", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const t = await setup();
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex", prompt: "A" });
    t.connections[0].onSend = () => {
      t.connections[0].end({ kind: "usage_limit", message: "limit", resetsAt: Date.now() });
      throw new Error("积压太多");
    };
    await expect(chats.send({ chatId: chat.id, text: "B" })).rejects.toThrow("积压太多");
    const offered = await recoveryOf(chats, chat.id);
    expect(offered).toMatchObject({ kind: "usage_limit", action: "continue" });
    expect(offered?.continueAt).toBeUndefined();
    await t.store.list();
    expect((await t.store.get(chat.id))?.usageLimit).toBeDefined();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.connections[0].sent).toEqual(["A", "B"]);
  });

  it("calls off a scheduled continue when 用量上限重置后自动继续 is turned off", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const t = await setup();
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "迁移" });
    t.connections[0].end({ kind: "usage_limit", message: "limit", resetsAt: Date.now() + 60_000 });
    expect((await recoveryOf(chats, chat.id))?.continueAt).toBeDefined();
    t.settings.autoContinueAfterUsageLimit = false;
    chats.recoverySettingsChanged();
    expect(await recoveryOf(chats, chat.id)).toMatchObject({ kind: "usage_limit", text: expect.stringContaining("设置里关掉了自动继续") });
    expect((await recoveryOf(chats, chat.id))?.continueAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.connections[0].sent).toEqual(["迁移"]);
  });

  it("looks at the settings again right before continuing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const t = await setup();
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "部署" });
    t.connections[0].end({ kind: "usage_limit", message: "limit", resetsAt: Date.now() + 60_000 });
    t.settings.autoContinueAfterUsageLimit = false;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.connections[0].sent).toEqual(["部署"]);
    expect((await recoveryOf(chats, chat.id))?.continueAt).toBeUndefined();
  });

  it("continues once a minute after the reset, says so, and can be called off", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-11-24T10:00:00Z"));
    const t = await setup();
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "重构" });
    const resetsAt = Date.now() + 3_600_000;
    t.connections[0].end({ kind: "usage_limit", message: "Claude 用量已达上限", resetsAt });
    const offered = await recoveryOf(chats, chat.id);
    expect(offered).toMatchObject({ kind: "usage_limit", action: "continue", continueAt: new Date(resetsAt + USAGE_LIMIT_MARGIN_MS).toISOString() });
    expect(offered?.text).toContain("自动接着做（这次中断只自动继续一次）");
    expect((await t.store.get(chat.id))?.usageLimit?.resetsAt).toBe(new Date(resetsAt).toISOString());
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(t.connections[0].sent).toEqual(["重构"]);
    await vi.advanceTimersByTimeAsync(USAGE_LIMIT_MARGIN_MS);
    await vi.waitFor(() => expect(t.connections[0].sent).toEqual(["重构", CHAT_CONTINUE_TEXT]));
    expect(await noticesOf(chats, chat.id)).toContain("用量上限应已重置，已自动接着做（这次中断只自动继续一次）。");
    expect((await t.store.get(chat.id))?.usageLimit).toBeUndefined();

    // A second cut, called off: nothing is sent at its reset.
    t.connections[0].end({ kind: "usage_limit", message: "Claude 用量已达上限", resetsAt: Date.now() + 60_000 });
    await chats.recover({ chatId: chat.id, action: "cancel" });
    expect(await recoveryOf(chats, chat.id)).toMatchObject({ kind: "usage_limit", text: expect.stringContaining("已取消自动继续") });
    expect((await recoveryOf(chats, chat.id))?.continueAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.connections[0].sent).toHaveLength(2);
    expect((await t.store.get(chat.id))?.usageLimit?.cancelled).toBe(true);
  });

  it("waits for the user when the reset time is unknown or automatic continues are off", async () => {
    const t = await setup({ resumeWorkOnRestart: true, autoContinueAfterUsageLimit: false });
    const chats = t.make();
    const { chat } = await chats.create({ hostId: "box", directory: "/srv/app", agent: "codex", prompt: "部署" });
    t.connections[0].end({ kind: "usage_limit", message: "limit", resetsAt: Date.now() + 60_000 });
    expect(await recoveryOf(chats, chat.id)).toEqual({ kind: "usage_limit", action: "continue", text: expect.stringContaining("设置里关掉了自动继续") });
    t.settings.autoContinueAfterUsageLimit = true;
    await chats.recover({ chatId: chat.id });
    t.connections[0].end({ kind: "usage_limit", message: "limit" });
    expect(await recoveryOf(chats, chat.id)).toEqual({ kind: "usage_limit", action: "continue", text: "Codex 用量已达上限，没有给出重置时间。到时点“继续”接着做。" });
  });

  it("schedules a cut waiting across a restart only with 重启后继续工作", async () => {
    const t = await setup();
    const first = t.make();
    const { chat } = await first.create({ hostId: "box", directory: "/srv/app", agent: "claude", prompt: "迁移" });
    t.connections[0].end({ kind: "usage_limit", message: "limit", resetsAt: Date.now() + 3_600_000 });
    await vi.waitFor(async () => expect((await t.store.get(chat.id))?.usageLimit).toBeDefined());
    await first.closeAll(0);

    t.settings.resumeWorkOnRestart = false;
    const second = t.make();
    await second.resumeAfterRestart();
    expect((await recoveryOf(second, chat.id))?.continueAt).toBeUndefined();
    await second.closeAll(0);

    t.settings.resumeWorkOnRestart = true;
    const third = t.make();
    await third.resumeAfterRestart();
    expect((await recoveryOf(third, chat.id))?.continueAt).toBeDefined();
    // Quitting stops the clock.
    await third.closeAll(0);
    expect(t.connections).toHaveLength(1);
  });
});
