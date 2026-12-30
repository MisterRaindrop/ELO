import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppSnapshot } from "../../shared/contracts";
import { brainProviders, type BrainModelOption } from "../../shared/bot-contracts";
import { BotRepository } from "../bots/BotRepository";
import { CoreDatabase } from "../core/database";
import type { BotSupervisor } from "../executions/BotSupervisor";
import type { ExecutionStore } from "../executions/ExecutionStore";
import { BotScheduleStore } from "../schedules/BotScheduleStore";
import { BotImageStore } from "../bots/bot-images";
import type { BotItemsService } from "../bots/bot-items-service";
import type { NeedsYouRow } from "../../shared/needs-you";
import type { RepoRuleRecord } from "../../shared/repo-rules";
import { MobileBots, type MobileBotsOptions } from "./mobile-bots";
import { MobileNotifications, type PushSendOptions } from "./mobile-notifications";

function setup(modelCatalog: () => Promise<BrainModelOption[]> = async () => [], options: MobileBotsOptions = {}, items?: BotItemsService) {
  const core = new CoreDatabase(":memory:");
  const bots = new BotRepository(core);
  const onUserMessage = vi.fn();
  const createExecutions = vi.fn(() => []);
  const validateUserMessage = vi.fn();
  const answerNativeQuestion = vi.fn();
  const answerChoice = vi.fn(async () => undefined);
  const threadSummaries = (conversationId: string) => bots.threads(conversationId).map((thread) => ({ id: thread.id, taskId: thread.taskId, title: thread.title, status: "running", unread: false, updatedAt: thread.updatedAt }));
  const supervisor = { replying: () => [], onUserMessage, createExecutions, validateUserMessage, answerNativeQuestion, answerChoice, threadSummaries, workingConversations: () => new Set<string>() } as unknown as BotSupervisor;
  const executionListeners = new Set<() => void>();
  const executionChange = () => executionListeners.forEach((listener) => listener());
  const executions = { list: () => [], active: () => [], onChange: (listener: () => void) => {
    executionListeners.add(listener); return () => { executionListeners.delete(listener); };
  } } as unknown as ExecutionStore;
  const schedules = new BotScheduleStore(core);
  const workspace = () => ({
    hosts: [{ host: { id: "h1", displayName: "本机" }, sessions: [
      { id: "s1", provider: "tmux" }, { id: "shell", provider: "shell" },
      { id: "cloud", provider: "moshi", cloud: { provider: "agy" } },
    ] }],
    tasks: [{ id: "t1", title: "检查任务", description: "只读验证", stage: "todo" }],
    stages: [{ id: "todo", labelZh: "待办" }],
  }) as unknown as AppSnapshot;
  return { core, bots, onUserMessage, createExecutions, validateUserMessage, answerNativeQuestion, answerChoice, executionChange, executionListeners,
    bridge: new MobileBots(bots, supervisor, executions, schedules, workspace, async () => "GPT", modelCatalog,
      undefined, items, undefined, undefined, undefined, options) };
}

describe("paired iPhone Bot bridge", () => {
  it("versions the full Bot snapshot and omits it for a matching client version", async () => {
    const t = setup();
    try {
      const first = await t.bridge.snapshot();
      expect(first.snapshotVersion).toMatch(/^[0-9a-f]{24}$/u);
      expect(await t.bridge.snapshot()).toEqual(first);
      expect(await t.bridge.snapshot({ sinceVersion: "" })).toEqual(first);
      const hydrate = vi.spyOn(t.bots, "snapshot");
      expect(await t.bridge.snapshot({ sinceVersion: first.snapshotVersion })).toEqual({
        unchanged: true, snapshotVersion: first.snapshotVersion,
      });
      expect(hydrate).not.toHaveBeenCalled();
      t.bridge.notifyNeedsYouChanged();
      await t.bridge.snapshot({ sinceVersion: first.snapshotVersion });
      expect(hydrate).toHaveBeenCalledTimes(1);
      const { bot } = t.bots.createBot({ name: "助手", avatar: "A", avatarKind: "monogram", responsibility: "看图", environment: "Mac" });
      const changed = await t.bridge.snapshot({ sinceVersion: first.snapshotVersion });
      expect(changed).toMatchObject({ bots: [{ id: bot.id }], snapshotVersion: expect.any(String) });
      expect(changed.snapshotVersion).not.toBe(first.snapshotVersion);
    } finally {
      t.core.close();
    }
  });

  it("passes all providers and catalog metadata to the phone without collapsing equal model ids", async () => {
    const models: BrainModelOption[] = brainProviders.map((provider) => ({
      provider, id: "same-model", label: `${provider} model`, labelEn: `${provider} model in English`,
      providerLabel: `${provider} provider`, providerLabelEn: `${provider} provider in English`,
      accountId: "work", accountLabel: "Work account", catalogSource: provider === "openai" || provider === "custom" || provider === "deepseek" ? "api" : "cli",
      isDefault: true, supportedEfforts: [], ...(provider === "gemini" ? { unavailableReason: "请先安装 gemini CLI" } : {}),
    }));
    const catalog = vi.fn(async () => models);
    const t = setup(catalog);
    expect(await t.bridge.modelOptions()).toEqual(models);
    expect(catalog).toHaveBeenCalledTimes(1);
    expect(JSON.parse(JSON.stringify(await t.bridge.modelOptions()))).toEqual(models);
    t.core.close();
  });

  it("keeps legacy model options without added metadata compatible", async () => {
    const models: BrainModelOption[] = [{ provider: "codex", id: "", label: "Codex（默认）", supportedEfforts: ["low", "medium"] }];
    const t = setup(async () => models);
    expect(await t.bridge.modelOptions()).toEqual(models);
    const conversation = t.bots.createBot({ name: "助手", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" }).conversation;
    expect(t.bridge.setOptions({ conversationId: conversation.id, brainProvider: "claude", brainModel: "sonnet" })).toMatchObject({ brainProvider: "claude", brainModel: "sonnet" });
    t.core.close();
  });

  it("validates providers with the shared contract and forwards every supported provider to Core", () => {
    const t = setup();
    const conversation = t.bots.createBot({ name: "助手", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" }).conversation;
    // Repository persistence is owned by Core; exercise the mobile boundary independently.
    const setOptions = vi.spyOn(t.bots, "setConversationOptions").mockReturnValue(conversation);
    for (const provider of brainProviders) {
      t.bridge.setOptions({ conversationId: conversation.id, brainProvider: provider, brainModel: "same-model" });
      expect(setOptions).toHaveBeenLastCalledWith(conversation.id, { brainProvider: provider, brainModel: "same-model" });
    }
    setOptions.mockClear();
    for (const brainProvider of ["unknown", "", null, 1, {}, ["codex"]]) {
      expect(() => t.bridge.setOptions({ conversationId: conversation.id, brainProvider })).toThrow("无效的模型提供方");
    }
    expect(setOptions).not.toHaveBeenCalled();
    t.bridge.setOptions({ conversationId: conversation.id, brainModel: "new-model" });
    expect(setOptions).toHaveBeenCalledWith(conversation.id, { brainModel: "new-model" });
    t.core.close();
  });

  it("creates one Mac Bot for a retried operation and exposes Mac-owned state", async () => {
    const t = setup();
    const input = { operationKey: "a".repeat(64), draft: { name: "代码助手", avatar: "sparkles", avatarKind: "symbol", responsibility: "代码", environment: "Mac" } };
    const created = t.bridge.create(input);
    expect(t.bridge.create(input)).toEqual(created);
    expect(t.bots.snapshot().bots).toHaveLength(1);
    expect(() => t.bridge.create({ ...input, draft: { ...input.draft, name: "另一个" } })).toThrow(/另一位/u);
    expect(await t.bridge.snapshot()).toMatchObject({ bots: [{ id: created.bot.id }], schedules: [], executions: [] });
  });

  it("lists each conversation's task threads with their parent, so the phone can open and badge them", async () => {
    const t = setup();
    const { conversation } = t.bots.createBot({ name: "助手", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" });
    const { thread } = t.bots.createThread(conversation.id, { id: "t1", title: "检查任务" });
    const snapshot = await t.bridge.snapshot();
    expect(snapshot.threads).toEqual([expect.objectContaining({ id: thread.id, parentId: conversation.id, taskId: "t1", title: "检查任务", status: "running" })]);
    // A thread is not a conversation of its own in the list.
    expect(snapshot.conversations.map((item) => item.id)).toEqual([conversation.id]);
  });

  it("sends a small custom picture along with its legacy initial", async () => {
    const t = setup();
    const picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=";
    const { bot } = t.bots.createBot({ name: "猫头鹰", avatar: picture, avatarKind: "image", responsibility: "看图", environment: "Mac" });
    expect((await t.bridge.snapshot()).bots).toMatchObject([{ id: bot.id, avatar: "", avatarKind: "monogram", avatarPicture: true, avatarDataUrl: picture }]);
    expect(t.bots.getBot(bot.id)?.avatarKind).toBe("image");
  });

  it.each([
    `data:image/png;base64,${"QUJD".repeat(24 * 1024)}`,
    "data:image/webp;base64,abc==",
  ])("keeps the fallback avatar for an oversized or malformed picture", async (picture) => {
    const t = setup();
    try {
      const { bot } = t.bots.createBot({ name: "猫头鹰", avatar: picture, avatarKind: "image", responsibility: "看图", environment: "Mac" });
      const [avatar] = (await t.bridge.snapshot()).bots;
      expect(avatar).toMatchObject({ id: bot.id, avatar: "", avatarKind: "monogram", avatarPicture: true });
      expect(avatar).not.toHaveProperty("avatarDataUrl");
      expect(t.bots.getBot(bot.id)?.avatar).toBe(picture);
    } finally {
      t.core.close();
    }
  });

  it("refuses cloud links and prevents dispatch through previously stored cloud links", () => {
    const t = setup();
    try {
      const { conversation } = t.bots.createBot({ name: "助手", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" });
      const target = { hostId: "h1", sessionId: "cloud" };
      expect(() => t.bridge.linkSession({ conversationId: conversation.id, ...target })).toThrow(/云端/u);
      expect(t.bots.getConversation(conversation.id)?.linkedTargets).toEqual([]);
      t.bots.setConversationOptions(conversation.id, { linkedTargets: [target] });
      expect(() => t.bridge.send({ conversationId: conversation.id, clientMessageId: "m1", text: "检查项目" })).toThrow(/云端/u);
      expect(t.createExecutions).not.toHaveBeenCalled();
      expect(t.bridge.unlinkSession({ conversationId: conversation.id, ...target }).linkedTargets).toEqual([]);
    } finally {
      t.core.close();
    }
  });

  it("uses normal chat routing for questions and supervised routing for bounded work", () => {
    const t = setup();
    const conversation = t.bots.createBot({ name: "助手", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" }).conversation;
    t.bridge.linkSession({ conversationId: conversation.id, hostId: "h1", sessionId: "s1" });
    t.bridge.send({ conversationId: conversation.id, clientMessageId: "m1", text: "当前状态怎么样？" });
    t.bridge.send({ conversationId: conversation.id, clientMessageId: "m2", text: "帮我审核 5 个 PR" });
    expect(t.createExecutions).toHaveBeenNthCalledWith(1, expect.objectContaining({ mode: "chat" }));
    expect(t.createExecutions).toHaveBeenNthCalledWith(2, expect.objectContaining({ mode: "supervised" }));
    expect(() => t.bridge.linkSession({ conversationId: conversation.id, hostId: "h1", sessionId: "shell" })).toThrow(/tmux/u);
  });

  it("stores a phone photo in the Bot image store and sends it as an image attachment", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-mobile-bot-image-"));
    try {
      const t = setup();
      const images = new BotImageStore(directory);
      const bridge = new MobileBots(t.bots, { replying: () => [], onUserMessage: t.onUserMessage } as unknown as BotSupervisor,
        { list: () => [], active: () => [] } as unknown as ExecutionStore, new BotScheduleStore(t.core), () => ({ hosts: [], tasks: [], stages: [] }) as unknown as AppSnapshot,
        async () => "GPT", async () => [], images);
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
      const saved = bridge.saveImage({ data: jpeg.toString("base64") });
      expect(saved).toMatchObject({ kind: "image", label: "图片" });
      expect(saved.id).toMatch(/^[0-9a-f]{32}\.jpg$/u);
      expect(bridge.image({ id: saved.id })).toEqual({ dataUrl: `data:image/jpeg;base64,${jpeg.toString("base64")}` });
      const conversation = t.bots.createBot({ name: "看图", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" }).conversation;
      const message = bridge.send({ conversationId: conversation.id, clientMessageId: "photo-1", text: "看看这张截图", attachments: [{ kind: "image", id: saved.id, label: "截图" }] });
      expect(message).toMatchObject({ meta: { kind: "attachments", items: [{ kind: "image", id: saved.id, label: "截图" }] } });
      expect(t.onUserMessage).toHaveBeenCalledTimes(1);
      expect(() => bridge.saveImage({ data: Buffer.from("not an image").toString("base64") })).toThrow(/PNG/u);
      expect(() => bridge.saveImage({ data: "A".repeat(960_004) })).toThrow(/太大/u);
      expect(() => bridge.send({ conversationId: conversation.id, clientMessageId: "photo-2", text: "再看", attachments: [{ kind: "image", id: `${"0".repeat(32)}.png` }] })).toThrow(/重新添加/u);
      const thirtyImages = Array.from({ length: 30 }, (_, index) => ({ kind: "image", id: saved.id, label: `截图 ${index + 1}` }));
      const batch = bridge.send({ conversationId: conversation.id, clientMessageId: "photo-30", text: "三十张", attachments: thirtyImages });
      expect(!Array.isArray(batch) && batch.meta?.kind === "attachments" ? batch.meta.items : []).toHaveLength(30);
      expect(() => bridge.send({
        conversationId: conversation.id,
        clientMessageId: "photo-31",
        text: "超了",
        attachments: [...thirtyImages, { kind: "image", id: saved.id, label: "第 31 张" }],
      })).toThrow(/最多带 30 张图片/u);
      expect(() => bridge.image({ id: "../../etc/passwd" })).toThrow(/不存在/u);
      expect(() => t.bridge.saveImage({ data: jpeg.toString("base64") })).toThrow(/不支持/u);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  const directories: string[] = [];
  afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

  it("keeps one Mac Bot for a retried creation across a Mac restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-mobile-bot-")); directories.push(directory);
    const path = join(directory, "core.sqlite");
    const input = { operationKey: "a".repeat(64), draft: { name: "代码助手", avatar: "sparkles", avatarKind: "symbol", responsibility: "代码", environment: "Mac" } };
    const open = (db: CoreDatabase) => {
      const bots = new BotRepository(db);
      const supervisor = { replying: () => [], onUserMessage: vi.fn(), createExecutions: vi.fn(() => []) } as unknown as BotSupervisor;
      const executions = { list: () => [], active: () => [] } as unknown as ExecutionStore;
      const workspace = () => ({ hosts: [], tasks: [], stages: [] }) as unknown as AppSnapshot;
      return { bots, bridge: new MobileBots(bots, supervisor, executions, new BotScheduleStore(db), workspace, async () => "GPT", async () => []) };
    };
    const db = new CoreDatabase(path);
    const created = open(db).bridge.create(input);
    db.close();
    const reopened = new CoreDatabase(path);
    const second = open(reopened);
    expect(second.bridge.create(input)).toEqual(created);
    expect(second.bots.snapshot().conversations.filter((item) => item.kind === "direct")).toHaveLength(1);
    reopened.close();
  });

  it("sends a retried message once and resolves attachments from Mac state only", () => {
    const t = setup();
    const conversation = t.bots.createBot({ name: "助手", avatar: "sparkles", avatarKind: "symbol", responsibility: "", environment: "Mac" }).conversation;
    const input = { conversationId: conversation.id, clientMessageId: "message-1", text: "今天做什么", attachments: [{ kind: "task", id: "t1", context: "fake secret", taskIds: ["wrong"] }] };
    t.bridge.send(input); t.bridge.send(input);
    expect(t.onUserMessage).toHaveBeenCalledTimes(1);
    const messages = t.bridge.messages({ conversationId: conversation.id });
    expect(messages.at(-1)?.meta).toMatchObject({ kind: "attachments", items: [{ label: "检查任务", taskIds: ["t1"] }] });
    expect(JSON.stringify(messages)).not.toContain("fake secret");
  });

  it("sends a reply to a waiting execution through chat routing even with linked sessions", () => {
    const t = setup();
    const conversation = t.bots.createBot({ name: "助手", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" }).conversation;
    t.bridge.linkSession({ conversationId: conversation.id, hostId: "h1", sessionId: "s1" });
    const input = { conversationId: conversation.id, clientMessageId: "reply-1", text: "确认完成", replyToExecutionId: "e1" };
    t.bridge.send(input); t.bridge.send(input);
    expect(t.createExecutions).not.toHaveBeenCalled();
    expect(t.validateUserMessage).toHaveBeenCalledWith(conversation.id, "e1", "确认完成");
    expect(t.onUserMessage).toHaveBeenCalledTimes(1);
    expect(t.onUserMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "确认完成" }), "e1");
    t.validateUserMessage.mockImplementationOnce(() => { throw new Error("这个任务已不在等待"); });
    expect(() => t.bridge.send({ ...input, clientMessageId: "reply-2" })).toThrow(/不在等待/u);
    expect(t.bridge.messages({ conversationId: conversation.id }).filter((message) => message.sender === "me")).toHaveLength(1);
  });

  it("checks native answers and choices before they reach the supervisor", async () => {
    const t = setup();
    t.bridge.answerQuestion({ executionId: "e1", answers: { q1: [" 第一项 "], q2: ["A", "B"] } });
    expect(t.answerNativeQuestion).toHaveBeenCalledWith("e1", { q1: ["第一项"], q2: ["A", "B"] });
    for (const answers of [{}, { q1: [] }, { q1: ["  "] }, { q1: "A" }]) expect(() => t.bridge.answerQuestion({ executionId: "e1", answers })).toThrow();
    await t.bridge.answerChoice({ executionId: "e1", choiceId: "c1", optionIds: ["o2"] });
    expect(t.answerChoice).toHaveBeenCalledWith("e1", "c1", ["o2"]);
    expect(() => t.bridge.answerChoice({ executionId: "e1", choiceId: "c1", optionIds: [] })).toThrow();
  });

  it("shows an animal picture on the phone as its emoji, and keeps the picture when the phone saves that emoji back", async () => {
    const t = setup();
    const { bot } = t.bots.createBot({ name: "狐狸", avatar: "fox", avatarKind: "animal", responsibility: "看门", environment: "Mac" });
    expect((await t.bridge.snapshot()).bots).toMatchObject([{ id: bot.id, avatar: "🦊", avatarKind: "emoji", avatarAnimalId: "fox" }]);
    // The phone renames it and sends the look it was given.
    const renamed = t.bridge.updateBot({ id: bot.id, draft: { name: "小狐狸", avatar: "🦊", avatarKind: "emoji", responsibility: "看门", environment: "Mac" } });
    expect(renamed).toMatchObject({ name: "小狐狸", avatar: "🦊", avatarKind: "emoji", avatarAnimalId: "fox" });
    expect(t.bots.getBot(bot.id)).toMatchObject({ name: "小狐狸", avatarKind: "animal", avatar: "fox" });
    // Another emoji is the phone choosing it.
    t.bridge.updateBot({ id: bot.id, draft: { name: "小狐狸", avatar: "🐙", avatarKind: "emoji", responsibility: "看门", environment: "Mac" } });
    expect(t.bots.getBot(bot.id)).toMatchObject({ avatarKind: "emoji", avatar: "🐙" });
  });

  it("edits a Bot without losing a picture the phone only saw as an initial, and pages older messages", () => {
    const t = setup();
    const picture = `data:image/png;base64,${"QUJD".repeat(50)}`;
    const { bot, conversation } = t.bots.createBot({ name: "猫头鹰", avatar: picture, avatarKind: "image", responsibility: "看图", environment: "Mac" });
    const updated = t.bridge.updateBot({ id: bot.id, draft: { name: "新名字", avatar: "", avatarKind: "monogram", responsibility: "看图", environment: "Mac" } });
    expect(updated).toMatchObject({ name: "新名字", avatarKind: "monogram", avatar: "", avatarPicture: true, avatarDataUrl: picture });
    expect(t.bots.getBot(bot.id)).toMatchObject({ name: "新名字", avatarKind: "image", avatar: picture });
    // Echoed back as it was sent: still the picture.
    t.bridge.updateBot({ id: bot.id, draft: { name: "新名字", avatar: "", avatarKind: "monogram", avatarPicture: true, responsibility: "看图", environment: "Mac" } });
    expect(t.bots.getBot(bot.id)).toMatchObject({ avatarKind: "image", avatar: picture });
    // The phone chose the initial itself.
    t.bridge.updateBot({ id: bot.id, draft: { name: "新名字", avatar: "", avatarKind: "monogram", avatarPicture: false, responsibility: "看图", environment: "Mac" } });
    expect(t.bots.getBot(bot.id)).toMatchObject({ avatarKind: "monogram", avatar: "" });
    t.bridge.updateBot({ id: bot.id, draft: { name: "新名字", avatar: "🦉", avatarKind: "emoji", responsibility: "", environment: "Mac" } });
    expect(t.bots.getBot(bot.id)).toMatchObject({ avatarKind: "emoji", avatar: "🦉" });
    expect(() => t.bridge.updateBot({ id: bot.id, draft: { name: "x", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac", runHostId: "missing" } })).toThrow(/主机/u);
    for (let index = 0; index < 5; index += 1) t.bots.appendMessage({ conversationId: conversation.id, clientMessageId: `m${index}`, sender: "me", text: `第 ${index} 条` });
    const latest = t.bridge.messages({ conversationId: conversation.id, limit: 2 });
    expect(latest.map((message) => message.text)).toEqual(["第 3 条", "第 4 条"]);
    expect(t.bridge.messages({ conversationId: conversation.id, limit: 2, beforeId: latest[0]!.id }).map((message) => message.text)).toEqual(["第 1 条", "第 2 条"]);
    t.bridge.deleteBot({ id: bot.id });
    expect(t.bots.snapshot().bots.find((item) => item.id === bot.id)).toBeUndefined();
  });
});

describe("paired iPhone Bot items and Needs you", () => {
  it("publishes Needs you with waiting sessions, and lets the phone answer and snooze items", async () => {
    const { BotItemStore } = await import("../bots/BotItemStore");
    const { BotItemsService } = await import("../bots/bot-items-service");
    const core = new CoreDatabase(":memory:");
    const bots = new BotRepository(core);
    const { bot, conversation } = bots.createBot({ name: "助手", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" });
    const store = new BotItemStore(core, {
      botName: (id) => bots.getBot(id)?.name ?? null,
      conversation: (id) => (bots.getConversation(id) ? { kind: "direct", title: bots.getConversation(id)!.name } : undefined),
      execution: () => undefined,
      task: () => undefined,
    });
    const wake = vi.fn();
    const executions = { list: () => [], active: () => [], pendingApproval: () => undefined } as unknown as ExecutionStore;
    const service = new BotItemsService({ store, bots, executions, wake });
    const workspace = () => ({
      hosts: [{ host: { id: "h1", displayName: "本机" }, sessions: [{ id: "s1", hostId: "h1", provider: "tmux", remoteSessionId: "dev", displayName: "dev", runtimeState: "waiting", attentionType: "permission" }] }],
      tasks: [], stages: [],
    }) as unknown as AppSnapshot;
    const supervisor = { replying: () => [], threadSummaries: () => [], workingConversations: () => new Set<string>() } as unknown as BotSupervisor;
    const bridge = new MobileBots(bots, supervisor, executions, new BotScheduleStore(core), workspace, async () => "GPT", async () => [],
      undefined, service, undefined, undefined, undefined, { subscribeNeedsYouChanges: (notify) => store.onChange(notify) });
    const changed = vi.fn();
    const off = bridge.onNeedsYouChanged(changed);

    const { uid } = store.add({ ownerBotId: bot.id, conversationId: conversation.id, title: "选环境", status: "working" }, { kind: "bot", botId: bot.id, conversationId: conversation.id });
    store.set(uid, { status: "needs_you", ask: { questions: [{ prompt: "哪里？", options: [{ label: "预发" }, { label: "生产" }] }] } }, { kind: "bot", botId: bot.id, conversationId: conversation.id });

    const needs = bridge.needsYou();
    await Promise.resolve();
    expect(changed).toHaveBeenLastCalledWith(needs.revision);
    expect(needs.count).toBe(2);
    expect(needs.rows.map((row) => row.kind)).toEqual(["session", "item"]);
    expect(needs.rows[0]).toMatchObject({ approval: true, title: "dev" });
    expect((await bridge.snapshot()).needsYou).toHaveLength(2);

    const list = bridge.botItems({});
    expect(list.items.map((item) => item.title)).toEqual(["选环境"]);
    const shown = bridge.botItem({ uid });
    bridge.botItemComment({ uid, text: "预发", answers: shown.item.question!.eventId });
    await Promise.resolve();
    expect(changed).toHaveBeenLastCalledWith(bridge.needsYou().revision);
    expect(bridge.needsYou().revision).not.toBe(needs.revision);
    expect(store.get(uid)?.status).toBe("working");
    expect(wake).toHaveBeenCalledWith(conversation.id, bot.id, expect.any(String));
    expect(store.show(uid).events.at(-2)).toMatchObject({ actor: { kind: "owner", device: "phone" } });
    const seen = store.get(uid)!.othersLastEventId;
    bridge.botItemSnooze({ items: [{ uid, othersLastEventId: seen }], until: Date.now() + 60_000 });
    expect(store.get(uid)?.snoozedUntil).toBeGreaterThan(Date.now());
    off(); core.close();
  });

  it("answers the phone plainly on a Mac without items", () => {
    const t = setup();
    expect(t.bridge.needsYou()).toEqual({ rows: [], count: 0, revision: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(() => t.bridge.botItems({})).toThrow("当前 Mac 不支持 Bot 事项");
  });
});

describe("Needs you revisions and immediate push integration", () => {
  const approval: NeedsYouRow = { key: "approval:a1", kind: "approval", approval: true, title: "部署", detail: "允许部署吗？",
    at: 10, conversationId: "c1", executionId: "e1", approvalId: "a1" };
  const question: NeedsYouRow = { key: "question:e2", kind: "question", approval: false, title: "环境", detail: "部署到哪里？", at: 20 };

  it("has a deterministic revision independent of order and changes it for card state and target changes", async () => {
    let rows = [approval, question];
    const items = { needsYou: () => rows } as unknown as BotItemsService;
    const t = setup(undefined, {}, items);
    try {
      const first = t.bridge.needsYou();
      expect(t.bridge.needsYouSnapshot()).toEqual(first);
      rows = [question, Object.fromEntries(Object.entries(approval).reverse()) as unknown as NeedsYouRow];
      expect(t.bridge.needsYou().revision).toBe(first.revision);
      expect((await t.bridge.snapshot()).needsYouRevision).toBe(first.revision);
      for (const update of [{ detail: "新的问题" }, { approval: false }, { kind: "plan" as const }, { approvalId: "a2" }, { at: 30 }]) {
        rows = [{ ...approval, ...update }, question];
        expect(t.bridge.needsYou().revision).not.toBe(first.revision);
      }
      rows = [question]; expect(t.bridge.needsYou().revision).not.toBe(first.revision);
    } finally { t.core.close(); }
  });

  it("coalesces execution, Bot and external events, ignores unrelated changes and releases subscriptions", async () => {
    let rows: NeedsYouRow[] = [];
    let externalChange!: () => void;
    const offExternal = vi.fn();
    const t = setup(undefined, { subscribeNeedsYouChanges(notify) { externalChange = notify; return offExternal; } },
      { needsYou: () => rows } as unknown as BotItemsService);
    const first = vi.fn(), second = vi.fn();
    const offFirst = t.bridge.onNeedsYouChanged(first), offSecond = t.bridge.onNeedsYouChanged(second);
    try {
      expect(t.executionListeners.size).toBe(1);
      t.executionChange(); externalChange(); await Promise.resolve();
      expect(first).not.toHaveBeenCalled();
      rows = [approval]; t.executionChange(); t.executionChange(); externalChange();
      await Promise.resolve();
      expect(first).toHaveBeenCalledExactlyOnceWith(t.bridge.needsYou().revision);
      expect(second).toHaveBeenCalledExactlyOnceWith(t.bridge.needsYou().revision);
      offFirst();
      rows = [approval, question];
      t.bots.createBot({ name: "助手", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" });
      await Promise.resolve(); expect(first).toHaveBeenCalledTimes(1); expect(second).toHaveBeenCalledTimes(2);
      rows = []; externalChange(); await Promise.resolve(); expect(second).toHaveBeenCalledTimes(3);
      offSecond(); expect(offExternal).toHaveBeenCalledTimes(1); expect(t.executionListeners.size).toBe(0);
      rows = [approval]; t.bridge.notifyNeedsYouChanged(); await Promise.resolve(); expect(second).toHaveBeenCalledTimes(3);
    } finally { offFirst(); offSecond(); t.core.close(); }
  });

  it("delivers an approval and its Mac-side resolution through the change hook without a five-second poll", async () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-needs-push-"));
    let rows: NeedsYouRow[] = [];
    const t = setup(undefined, {}, { needsYou: () => rows } as unknown as BotItemsService);
    const sends: Array<{ payload: unknown; options?: PushSendOptions }> = [];
    const push = new MobileNotifications(directory, () => ({ hosts: [] }) as unknown as AppSnapshot, {
      async send(_, payload, options) { sends.push({ payload, options }); return 200; },
    }, Date.now, { needsYou: () => t.bridge.needsYouSnapshot().rows,
      subscribeNeedsYou: (notify) => t.bridge.onNeedsYouChanged(notify) });
    try {
      await push.start();
      await push.register("phone", { kind: "bot_needs_you", bundle: "com.misterraindrop.moshi.ios.dev", sandbox: true,
        token: "a".repeat(64), macFingerprint: "b".repeat(64) });
      rows = [approval]; t.executionChange();
      await vi.waitFor(() => expect(sends[0]).toMatchObject({ payload: { needsYou: { approvalId: "a1", executionId: "e1" } } }));
      rows = []; t.executionChange();
      await vi.waitFor(() => expect(sends[1]).toMatchObject({ options: { pushType: "background" },
        payload: { resolvedNeedsYouKeys: [approval.key], aps: { badge: 0 } } }));
      expect(sends).toHaveLength(2);
      // Drain any atomic write still completing after the accepted push.
      await push.tick();
    } finally { push.stop(); t.core.close(); rmSync(directory, { recursive: true, force: true }); }
  });
});

describe("mobile repository watch rules", () => {
  function rulesFixture(runNow = vi.fn(async () => ({ checked: true }))) {
    const rule: RepoRuleRecord = { id: "r1", botId: "placeholder", conversationId: "chat", source: "gitlab", host: "git.example.com",
      repo: "team/subgroup/project", triggers: ["review_requested", "ci_failed"], targetBranch: "main", autoReply: true, enabled: true,
      createdAt: "2026-01-01", updatedAt: "2026-02-01", lastCheckedAt: "2026-02-01", lastError: "previous check failed" };
    const list = vi.fn((botId?: string) => botId === undefined || botId === rule.botId ? [rule] : []);
    const save = vi.fn((draft) => ({ ...rule, ...draft }));
    const remove = vi.fn();
    const t = setup(undefined, { repoRules: { list, save, delete: remove, runNow } });
    const bot = t.bots.createBot({ name: "助手", avatar: "A", avatarKind: "monogram", responsibility: "", environment: "Mac" }).bot;
    rule.botId = bot.id;
    return { ...t, rule, list, save, remove, runNow };
  }

  it("lists all or one Bot's rules and toggles only enabled while preserving the Mac's configuration", () => {
    const t = rulesFixture();
    try {
      expect(t.bridge.repoRules()).toEqual([t.rule]);
      expect(t.list).toHaveBeenLastCalledWith(undefined);
      expect(t.bridge.repoRules({ botId: t.rule.botId })).toEqual([t.rule]);
      expect(t.list).toHaveBeenLastCalledWith(t.rule.botId);
      expect(t.bridge.setRepoRuleEnabled({ id: "r1", enabled: false, repo: "attacker/repo", botId: "attacker", autoReply: false }))
        .toMatchObject({ ...t.rule, enabled: false });
      expect(t.save).toHaveBeenLastCalledWith({ id: "r1", botId: t.rule.botId, conversationId: "chat", source: "gitlab",
        host: "git.example.com", repo: "team/subgroup/project", triggers: ["review_requested", "ci_failed"], targetBranch: "main", autoReply: true, enabled: false });
      t.bridge.setRepoRuleEnabled({ id: "r1", enabled: true });
      expect(t.save.mock.lastCall?.[0].enabled).toBe(true);
      expect(t.remove).not.toHaveBeenCalled();
    } finally { t.core.close(); }
  });

  it("runs only a known rule and propagates runner errors", async () => {
    const t = rulesFixture();
    try {
      await expect(t.bridge.runRepoRuleNow({ id: "r1" })).resolves.toEqual({ checked: true });
      expect(t.runNow).toHaveBeenCalledExactlyOnceWith("r1");
      t.runNow.mockRejectedValueOnce(new Error("provider offline"));
      await expect(t.bridge.runRepoRuleNow({ id: "r1" })).rejects.toThrow("provider offline");
      expect(() => t.bridge.runRepoRuleNow({ id: "missing" })).toThrow("仓库规则不存在");
    } finally { t.core.close(); }
  });

  it("rejects malformed requests, missing rules and unknown Bots before mutating anything", () => {
    const t = rulesFixture();
    try {
      for (const input of [null, [], 1, { botId: 1 }, { botId: "missing" }]) expect(() => t.bridge.repoRules(input)).toThrow();
      for (const input of [null, [], {}, { id: "" }, { id: "r1", enabled: "false" }, { id: "r1", enabled: 0 }, { id: "missing", enabled: true }]) {
        expect(() => t.bridge.setRepoRuleEnabled(input)).toThrow();
      }
      for (const input of [null, [], {}, { id: 1 }, { id: "" }, { id: "missing" }]) expect(() => t.bridge.runRepoRuleNow(input)).toThrow();
      expect(t.save).not.toHaveBeenCalled(); expect(t.runNow).not.toHaveBeenCalled(); expect(t.remove).not.toHaveBeenCalled();
    } finally { t.core.close(); }
  });

  it("preserves old constructors and reports absent rule stores and runners clearly", () => {
    const t = setup();
    const withStore = setup(undefined, { repoRules: { list: () => [{ id: "r1" } as RepoRuleRecord],
      save: () => { throw new Error("unused"); }, delete: () => {} } });
    try {
      expect(() => t.bridge.repoRules()).toThrow("当前 Mac 不支持仓库规则");
      expect(() => t.bridge.setRepoRuleEnabled({ id: "r1", enabled: true })).toThrow("当前 Mac 不支持仓库规则");
      expect(() => t.bridge.runRepoRuleNow({ id: "r1" })).toThrow("当前 Mac 不支持仓库规则");
      expect(() => withStore.bridge.runRepoRuleNow({ id: "r1" })).toThrow("当前 Mac 不支持立即检查仓库规则");
    } finally { t.core.close(); withStore.core.close(); }
  });
});
