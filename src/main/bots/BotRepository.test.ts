import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreDatabase, coreSchemaVersion } from "../core/database";
import { BotRepository, parseAttachments } from "./BotRepository";
import { coreHostId } from "../../shared/execution-contracts";
import { brainProviders } from "../../shared/bot-contracts";

const draft = {
  name: "发布检查",
  avatar: "🚀",
  avatarKind: "emoji" as const,
  responsibility: "检查发布清单",
  environment: "本机",
};

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function memoryRepository(maxMessages?: number): BotRepository {
  return new BotRepository(new CoreDatabase(":memory:"), undefined, maxMessages);
}

describe("BotRepository", () => {
  it("checks every live root and thread in one lookup without reading messages or members", () => {
    const core = new CoreDatabase(":memory:");
    try {
      const repo = new BotRepository(core);
      core.db.exec(`INSERT INTO conversations(id, parent_id, kind, name, created_at, updated_at, archived_at) VALUES
        ('a', NULL, 'group', 'a', 'now', 'now', NULL), ('b', NULL, 'group', 'b', 'now', 'now', 'gone'),
        ('t', 'a', 'group', 't', 'now', 'now', NULL), ('u', 'b', 'group', 'u', 'now', 'now', NULL)`);
      const prepare = vi.spyOn(core.db, "prepare");
      expect(repo.listLiveConversationIds([])).toEqual(new Set());
      expect(repo.listLiveConversationIds(["a", "b", "t", "u", "a", "missing"])).toEqual(new Set(["a", "t"]));
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(prepare.mock.calls[0][0]).not.toMatch(/members|messages|count/i);
    } finally { core.close(); }
  });

  it("reads 1,000 roots with members and latest messages in four queries regardless of thread count", () => {
    const core = new CoreDatabase(":memory:");
    try {
      const repository = new BotRepository(core);
      core.db.exec(`
        WITH RECURSIVE nums(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM nums WHERE i < 1001)
        INSERT INTO conversations(id, kind, name, created_at, updated_at, archived_at)
          SELECT 'c' || i, 'group', 'group', 'now', 'now', CASE WHEN i = 1001 THEN 'gone' END FROM nums;
        INSERT INTO conversation_members SELECT id, 'a', 1 FROM conversations WHERE id != 'c1';
        INSERT INTO conversation_members SELECT id, 'z', 0 FROM conversations WHERE id != 'c1';
        INSERT INTO messages(id, conversation_id, sender, text, created_at)
          SELECT id, id, 'system', 'older', '2026' FROM conversations WHERE id != 'c1';
        INSERT INTO conversations(id, parent_id, task_id, kind, name, created_at, updated_at)
          SELECT id || '-' || n, id, n, 'group', 'thread', 'now', 'now'
          FROM conversations CROSS JOIN (SELECT 1 n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5)
          WHERE archived_at IS NULL;
        INSERT INTO messages(id, conversation_id, sender, text, created_at)
          SELECT id, id, 'system', 'thread', 'now' FROM conversations WHERE parent_id IS NOT NULL;
      `);
      const { message } = repository.appendMessage({
        conversationId: "c2", sender: "bot", senderBotId: "z", text: "last\0消息", createdAt: "2025",
        replyTo: { messageId: "c2", sender: "system", excerpt: "older" }, meta: { kind: "attachments", items: [] },
      });
      const prepare = vi.spyOn(core.db, "prepare");
      const { conversations } = repository.snapshot();
      expect(prepare).toHaveBeenCalledTimes(4);
      expect(conversations).toHaveLength(1000);
      expect(conversations[0]).toMatchObject({ id: "c1000", memberIds: ["z", "a"], messageCount: 1, lastMessage: { text: "older" } });
      expect(conversations.at(-2)).toMatchObject({ id: "c1", memberIds: [], messageCount: 0 });
      expect(conversations.at(-2)).not.toHaveProperty("lastMessage");
      expect(conversations.at(-1)).toMatchObject({ id: "c2", messageCount: 2, lastMessage: message });
      repository.appendMessage({ conversationId: "c1-1", sender: "me", text: "a\0b" + "汉".repeat(500) });
      prepare.mockClear();
      const threads = repository.threadPreviews(conversations.map(({ id }) => id));
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(threads).toHaveLength(5000);
      expect(threads.find(({ thread }) => thread.id === "c1-1")?.last?.text).toBe("a\0b" + "汉".repeat(398));
    } finally { core.close(); }
  });

  it.each(["", "  \t "])("persists deletion of an outgoing model while saving another Agent (%j)", (cleared) => {
    const core = new CoreDatabase(":memory:");
    try {
      const repository = new BotRepository(core);
      const { bot } = repository.createBot({ ...draft, defaultAgent: "codex", model: "old-codex", agentModels: { claude: "opus" } });
      const saved = repository.updateBot(bot.id, { ...draft, defaultAgent: "claude", agentModels: { codex: cleared, claude: "opus" } });
      expect(saved).toMatchObject({ model: "opus", agentModels: { claude: "opus" } });
      expect(core.db.prepare("SELECT agent_models_json FROM bots WHERE id = ?").get(bot.id)).toEqual({ agent_models_json: '{"claude":"opus"}' });
      const reopened = new BotRepository(core);
      const restored = reopened.updateBot(bot.id, { ...draft, defaultAgent: "codex" });
      expect(restored.model).toBeUndefined();
      expect(restored.agentModels).toEqual({ claude: "opus" });
    } finally { core.close(); }
  });

  it("migrates legacy databases once without changing existing Bots or the core schema version", () => {
    const core = new CoreDatabase(":memory:");
    try {
      const first = new BotRepository(core);
      const { bot } = first.createBot({ ...draft, defaultAgent: "codex", model: "legacy-gpt" });
      core.db.exec("ALTER TABLE bots DROP COLUMN agent_models_json");
      const repository = new BotRepository(core);
      expect(repository.getBot(bot.id)).toMatchObject({ defaultAgent: "codex", model: "legacy-gpt" });
      expect(repository.getBot(bot.id)?.agentModels).toBeUndefined();
      expect(repository.updateBot(bot.id, { ...draft, defaultAgent: "antigravity", model: "neon" }).agentModels)
        .toEqual({ codex: "legacy-gpt", antigravity: "neon" });
      const again = new BotRepository(core);
      expect(again.getBot(bot.id)?.agentModels).toEqual({ codex: "legacy-gpt", antigravity: "neon" });
      const columns = core.db.prepare("PRAGMA table_info(bots)").all() as Array<{ name: string; notnull: number }>;
      expect(columns.filter((column) => column.name === "agent_models_json")).toEqual([expect.objectContaining({ notnull: 0 })]);
      expect(core.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
    } finally { core.close(); }
  });

  it("persists normalized per-Agent models across database reopen and snapshots", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-agent-models-"));
    directories.push(directory);
    const path = join(directory, "core.sqlite");
    const core = new CoreDatabase(path);
    let id: string;
    try {
      const repository = new BotRepository(core);
      const { bot } = repository.createBot({ ...draft, defaultAgent: "antigravity", model: " gemini-4-neon-high ",
        agentModels: { codex: " gpt-codex ", claude: "opus", "acp:custom-agent": "vendor/model" }, hostIds: ["host-a"], rules: { crossReview: true } });
      id = bot.id;
      expect(bot.agentModels).toEqual({ codex: "gpt-codex", claude: "opus", "acp:custom-agent": "vendor/model", antigravity: "gemini-4-neon-high" });
      const row = core.db.prepare("SELECT agent_models_json FROM bots WHERE id = ?").get(id) as { agent_models_json: string };
      expect(JSON.parse(row.agent_models_json)).toEqual(bot.agentModels);
    } finally { core.close(); }
    const reopened = new CoreDatabase(path);
    try {
      const repository = new BotRepository(reopened);
      expect(repository.getBot(id!)).toMatchObject({ defaultAgent: "antigravity", model: "gemini-4-neon-high", agentModels: { codex: "gpt-codex", claude: "opus", antigravity: "gemini-4-neon-high", "acp:custom-agent": "vendor/model" }, hostIds: ["host-a"], rules: { crossReview: true } });
      expect(repository.snapshot().bots.find((bot) => bot.id === id)).toEqual(repository.getBot(id!));
      expect(repository.updateBot(id!, { ...draft, defaultAgent: "codex" })).toMatchObject({ model: "gpt-codex", agentModels: { antigravity: "gemini-4-neon-high", codex: "gpt-codex" } });
    } finally { reopened.close(); }
  });

  it("remembers and restores each Agent's model through Bot updates", () => {
    const core = new CoreDatabase(":memory:");
    try {
      const repository = new BotRepository(core);
      const { bot } = repository.createBot({ ...draft, defaultAgent: "codex", model: "gpt" });
      expect(repository.updateBot(bot.id, { ...draft, defaultAgent: "antigravity", model: "neon" }))
        .toMatchObject({ defaultAgent: "antigravity", model: "neon", agentModels: { codex: "gpt", antigravity: "neon" } });
      expect(repository.updateBot(bot.id, { ...draft, defaultAgent: "claude", agentModels: { claude: "sonnet" } }).model).toBe("sonnet");
      expect(repository.updateBot(bot.id, { ...draft, defaultAgent: "codex" }).model).toBe("gpt");
      expect(repository.updateBot(bot.id, { ...draft, defaultAgent: "antigravity" }).model).toBe("neon");
      const custom = repository.updateBot(bot.id, { ...draft, defaultAgent: "acp:custom-agent", model: "vendor/custom" });
      expect(custom).toMatchObject({ model: "vendor/custom", agentModels: { "acp:custom-agent": "vendor/custom" } });
      const cleared = repository.updateBot(bot.id, { ...draft, defaultAgent: "antigravity", model: "" });
      expect(cleared.model).toBeUndefined();
      expect(cleared.agentModels).toEqual({ codex: "gpt", claude: "sonnet", "acp:custom-agent": "vendor/custom" });
      expect(repository.updateBot(bot.id, { ...draft, defaultAgent: "codex" }).model).toBe("gpt");
      const automatic = repository.updateBot(bot.id, draft);
      expect(automatic.defaultAgent).toBeUndefined();
      expect(automatic.model).toBeUndefined();
      expect(automatic.agentModels).toEqual(cleared.agentModels);
    } finally { core.close(); }
  });

  it("supports map-only choices up to 200 characters without violating the legacy column limit", () => {
    const core = new CoreDatabase(":memory:");
    try {
      const repository = new BotRepository(core);
      const long = "m".repeat(200);
      const { bot } = repository.createBot({ ...draft, defaultAgent: "antigravity", agentModels: { antigravity: ` ${long} ` } });
      expect(bot.model).toBe(long);
      expect(bot.agentModels).toEqual({ antigravity: long });
      expect(repository.updateBot(bot.id, { ...draft, defaultAgent: "codex", agentModels: { codex: "gpt" } }).model).toBe("gpt");
      expect(repository.updateBot(bot.id, { ...draft, defaultAgent: "antigravity" }).model).toBe(long);
      expect(core.db.prepare("SELECT model FROM bots WHERE id = ?").get(bot.id)).toEqual({ model: null });
      expect(repository.updateBot(bot.id, { ...repository.getBot(bot.id)! }).model).toBe(long);
      expect(repository.createBot({ ...draft, defaultAgent: "antigravity", model: long }).bot.agentModels).toEqual({ antigravity: long });
    } finally { core.close(); }
  });

  it.each([
    null, [], "invalid", 42, { "bad id": "model" }, { "Bad": "model" }, { "../codex": "model" },
    { ["a".repeat(33)]: "model" }, JSON.parse('{"__proto__":"model"}'),
    { codex: 42 }, { codex: null }, { codex: {} }, { codex: "x".repeat(201) },
  ])("rejects invalid agentModels %j atomically", (agentModels) => {
    const core = new CoreDatabase(":memory:");
    try {
      const repository = new BotRepository(core);
      const { bot } = repository.createBot({ ...draft, defaultAgent: "antigravity", model: "neon" });
      const before = repository.snapshot();
      // Input arrives from IPC, so runtime validation must reject non-contract values too.
      const input = { ...draft, agentModels } as Parameters<BotRepository["createBot"]>[0];
      expect(() => repository.createBot(input)).toThrow("Agent 模型");
      expect(() => repository.updateBot(bot.id, input)).toThrow("Agent 模型");
      expect(repository.snapshot()).toEqual(before);
    } finally { core.close(); }
  });

  it.each(["{invalid", "null", "[]", '{"bad id":"model"}', '{"codex":""}'])("ignores malformed persisted agentModels JSON %s", (json) => {
    const core = new CoreDatabase(":memory:");
    try {
      const repository = new BotRepository(core);
      const { bot } = repository.createBot(draft);
      core.db.prepare("UPDATE bots SET agent_models_json = ? WHERE id = ?").run(json, bot.id);
      expect(repository.getBot(bot.id)?.agentModels).toBeUndefined();
      expect(repository.snapshot().bots[0]?.agentModels).toBeUndefined();
    } finally { core.close(); }
  });

  it("keeps maps optional and includes explicit per-Agent choices in creation idempotency", () => {
    const core = new CoreDatabase(":memory:");
    try {
      const repository = new BotRepository(core);
      const { bot } = repository.createBot({ ...draft, agentModels: {} });
      expect(bot.agentModels).toBeUndefined();
      expect(core.db.prepare("SELECT agent_models_json FROM bots WHERE id = ?").get(bot.id)).toEqual({ agent_models_json: null });
      const key = "c".repeat(64);
      const input = { ...draft, agentModels: { antigravity: "neon" } };
      const created = repository.createBot(input, key);
      expect(repository.createBot(input, key)).toEqual(created);
      expect(() => repository.createBot({ ...input, agentModels: { antigravity: "opus" } }, key)).toThrow("另一位 Bot");
    } finally { core.close(); }
  });

  it("keeps iPhone Bot creation idempotent for one operation key", () => {
    const repository = memoryRepository();
    const key = "a".repeat(64);
    const created = repository.createBot(draft, key);
    expect(repository.createBot(draft, key)).toEqual(created);
    expect(repository.snapshot().bots).toHaveLength(1);
    expect(() => repository.createBot({ ...draft, name: "另一个" }, key)).toThrow(/另一位/u);
  });

  it("persists Bots, conversations, and messages across reopen", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-core-"));
    directories.push(directory);
    const path = join(directory, "moshi-core.sqlite");
    const first = new CoreDatabase(path);
    const repository = new BotRepository(first);
    repository.initialize(undefined);
    const operationKey = "b".repeat(64);
    const { bot, conversation } = repository.createBot(draft, operationKey);
    repository.appendMessage({ conversationId: conversation.id, sender: "me", text: "开始吧", clientMessageId: "c1" });
    first.close();

    const reopened = new CoreDatabase(path);
    const again = new BotRepository(reopened);
    expect(reopened.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
    expect(again.initialize(undefined)).toBe(false);
    expect(again.createBot(draft, operationKey)).toMatchObject({ bot: { id: bot.id }, conversation: { id: conversation.id } });
    const snapshot = again.snapshot();
    expect(snapshot.bots.map((bot) => bot.name)).toEqual(["个人助手", "发布检查"]);
    expect(again.messages(conversation.id).map((message) => message.text)).toContain("开始吧");
    reopened.close();
  });

  it("preserves NUL and Unicode in message text when appending and reopening", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-core-nul-"));
    directories.push(directory);
    const path = join(directory, "moshi-core.sqlite");
    const first = new CoreDatabase(path);
    const text = "before\0中😀\0after\0";
    let input: { conversationId: string; sender: "me"; text: string; clientMessageId: string };
    let id: string;
    try {
      const repository = new BotRepository(first);
      const { conversation } = repository.createBot(draft);
      input = { conversationId: conversation.id, sender: "me", text, clientMessageId: "with-nul" };
      const result = repository.appendMessage(input);
      expect(result).toMatchObject({ created: true, message: { text } });
      id = result.message.id;
    } finally {
      first.close();
    }

    const reopened = new CoreDatabase(path);
    try {
      const repository = new BotRepository(reopened);
      const message = { id, text };
      expect(repository.appendMessage(input)).toMatchObject({ created: false, message });
      expect(repository.findMessage(id)).toMatchObject(message);
      expect(repository.findMessageByClientId(input.conversationId, input.clientMessageId)).toMatchObject(message);
      expect(repository.messages(input.conversationId).at(-1)).toMatchObject(message);
      expect(repository.snapshot().conversations.find(({ id }) => id === input.conversationId)?.lastMessage).toMatchObject(message);
      expect(repository.searchMessages("before")).toMatchObject([message]);
    } finally {
      reopened.close();
    }
  });

  it.each(brainProviders)("persists and reloads the %s brain provider", (brainProvider) => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-brain-provider-"));
    directories.push(directory);
    const path = join(directory, "moshi-core.sqlite");
    const first = new CoreDatabase(path);
    let conversationId: string;
    let botId: string;
    try {
      const repository = new BotRepository(first);
      const { bot, conversation } = repository.createBot({ ...draft, defaultAgent: brainProvider, model: "bot-model" });
      botId = bot.id;
      conversationId = conversation.id;
      expect(repository.getBot(botId)).toMatchObject({ defaultAgent: brainProvider, model: "bot-model" });
      expect(repository.setConversationOptions(conversationId, { brainProvider, brainModel: "provider-model" }))
        .toMatchObject({ brainProvider, brainModel: "provider-model" });
      expect(first.db.prepare("SELECT brain_provider FROM conversations WHERE id = ?").get(conversationId))
        .toEqual({ brain_provider: brainProvider });
    } finally {
      first.close();
    }

    const reopened = new CoreDatabase(path);
    try {
      const repository = new BotRepository(reopened);
      expect(repository.getBot(botId!)).toMatchObject({ defaultAgent: brainProvider, model: "bot-model" });
      expect(repository.updateBot(botId!, { ...draft, defaultAgent: brainProvider, model: "updated-bot-model" }))
        .toMatchObject({ defaultAgent: brainProvider, model: "updated-bot-model" });
      expect(repository.getConversation(conversationId!)).toMatchObject({ brainProvider, brainModel: "provider-model" });
      expect(repository.snapshot().conversations.find((conversation) => conversation.id === conversationId))
        .toMatchObject({ brainProvider, brainModel: "provider-model" });
      // Updating another option must keep the provider loaded from storage.
      expect(repository.setConversationOptions(conversationId!, { reasoningEffort: "high" }).brainProvider).toBe(brainProvider);
      const changed = repository.setConversationOptions(conversationId!, { brainProvider: brainProvider === "codex" ? "antigravity" : "codex" });
      expect(changed.brainModel).toBeUndefined();
      expect(changed.reasoningEffort).toBe("auto");
    } finally {
      reopened.close();
    }
  });

  it.each(["invalid", "Codex", "", null, 42, {}, ["claude"]])("rejects an invalid brain provider %j without changing storage", (brainProvider) => {
    const core = new CoreDatabase(":memory:");
    try {
      const repository = new BotRepository(core);
      const { conversation } = repository.createBot(draft);
      repository.setConversationOptions(conversation.id, { brainProvider: "gemini" });
      expect(() => repository.setConversationOptions(conversation.id, { brainProvider })).toThrow("无效的模型提供方");
      expect(repository.getConversation(conversation.id)?.brainProvider).toBe("gemini");
    } finally {
      core.close();
    }
  });

  it.each([null, "retired-provider"])("loads legacy brain provider %j as codex", (brainProvider) => {
    const core = new CoreDatabase(":memory:");
    try {
      const repository = new BotRepository(core);
      const { conversation } = repository.createBot(draft);
      // Model a legacy nullable column; the current schema makes it NOT NULL.
      core.db.exec("ALTER TABLE conversations RENAME COLUMN brain_provider TO legacy_brain_provider");
      core.db.exec("ALTER TABLE conversations ADD COLUMN brain_provider TEXT");
      core.db.prepare("UPDATE conversations SET brain_provider = ? WHERE id = ?").run(brainProvider, conversation.id);
      expect(repository.getConversation(conversation.id)?.brainProvider).toBe("codex");
    } finally {
      core.close();
    }
  });

  it("keeps a Bot's default hosts and each conversation's thinking depth and permission level", () => {
    const repository = memoryRepository();
    repository.initialize(undefined);
    const { bot, conversation } = repository.createBot({ ...draft, hostIds: ["h1", "h2", "h1"] });
    expect(repository.getBot(bot.id)?.hostIds).toEqual(["h1", "h2"]);
    expect(repository.updateBot(bot.id, { ...draft, hostIds: [] }).hostIds).toBeUndefined();
    expect(() => repository.createBot({ ...draft, allowAllHosts: false, hostIds: [] })).toThrow("至少选择一台主机");
    expect(() => repository.createBot({ ...draft, allowAllHosts: false })).toThrow("至少选择一台主机");
    expect(repository.createBot({ ...draft, allowAllHosts: false, hostIds: ["h1"] }).bot.hostIds).toEqual(["h1"]);
    // Many hosts are kept, not silently cut; an absurd number is refused.
    const many = Array.from({ length: 80 }, (_, index) => `h${index}`);
    expect(repository.updateBot(bot.id, { ...draft, hostIds: many }).hostIds).toHaveLength(80);
    expect(() => repository.updateBot(bot.id, { ...draft, hostIds: Array.from({ length: 501 }, (_, index) => `x${index}`) })).toThrow("最多 500");
    expect(repository.getConversation(conversation.id)).toMatchObject({ reasoningEffort: "auto", approvalLevel: "readonly", brainProvider: "codex", linkedTargets: [] });
    expect(repository.setConversationOptions(conversation.id, {
      reasoningEffort: "high", approvalLevel: "auto", brainProvider: "claude", brainModel: "sonnet",
      linkedTargets: [{ hostId: "h1", sessionId: "s1" }, { hostId: "h1", sessionId: "s1" }],
    })).toMatchObject({ reasoningEffort: "high", approvalLevel: "auto", brainProvider: "claude", brainModel: "sonnet", linkedTargets: [{ hostId: "h1", sessionId: "s1" }] });
    const native = { hostId: "moshi-core", sessionId: "native-1", transport: "native" as const, provider: "claude" as const, cwd: resolve("/tmp/project"), label: "project" };
    expect(repository.setConversationOptions(conversation.id, { linkedTargets: [native] }).linkedTargets).toEqual([native]);
    expect(() => repository.setConversationOptions(conversation.id, { linkedTargets: [{ ...native, cwd: "relative" }] })).toThrow("绝对路径");
    expect(() => repository.setConversationOptions(conversation.id, { linkedTargets: [{ ...native, cwd: "/" }] })).toThrow("根目录");
    expect(() => repository.setConversationOptions(conversation.id, { linkedTargets: [{ ...native, cwd: "/Users/.." }] })).toThrow("根目录");
    expect(() => repository.setConversationOptions(conversation.id, { reasoningEffort: "turbo" })).toThrow("无效的思考深度");
    const group = repository.createGroup({ name: "组", memberIds: [bot.id, "personal-assistant"] });
    expect(() => repository.setConversationOptions(group.id, { approvalLevel: "full" })).toThrow("主管");
    expect(repository.setConversationOptions(group.id, { reasoningEffort: "low" }).reasoningEffort).toBe("low");
  });

  it("keeps a Bot's default Agent and a conversation's workspace, and refuses invalid ones", () => {
    const repository = memoryRepository();
    const { bot, conversation } = repository.createBot({ ...draft, defaultAgent: "codex" });
    expect(repository.getBot(bot.id)?.defaultAgent).toBe("codex");
    repository.updateBot(bot.id, { ...draft });
    expect(repository.getBot(bot.id)?.defaultAgent).toBeUndefined();
    expect(() => repository.createBot({ ...draft, defaultAgent: "Not An Id" })).toThrow("无效的默认 Agent");

    expect(repository.getConversation(conversation.id)?.workspace).toBeUndefined();
    repository.setConversationOptions(conversation.id, { workspace: { kind: "project", hostId: "moshi-core", path: "/Users/me/repo/" , isolate: false } });
    expect(repository.getConversation(conversation.id)?.workspace).toEqual({ kind: "project", hostId: "moshi-core", path: resolve("/Users/me/repo"), isolate: false });
    repository.setConversationOptions(conversation.id, { workspace: { kind: "project", hostId: "h1", path: "/home/me/repo" } });
    expect(repository.getConversation(conversation.id)?.workspace).toEqual({ kind: "project", hostId: "h1", path: "/home/me/repo" });
    expect(() => repository.setConversationOptions(conversation.id, { workspace: { kind: "project", hostId: "moshi-core", path: "/" } })).toThrow("根目录");
    expect(() => repository.setConversationOptions(conversation.id, { workspace: { kind: "project", hostId: "moshi-core", path: "repo" } })).toThrow("绝对路径");
    expect(() => repository.setConversationOptions(conversation.id, { workspace: { kind: "temp", hostId: "h1" } })).toThrow("只能在本机");
    // Core records what it resolved only if the user did not change the workspace meanwhile.
    const current = repository.getConversation(conversation.id)!.workspace;
    expect(repository.updateWorkspace(conversation.id, undefined, { kind: "temp", hostId: "moshi-core", path: "/tmp/x" })).toBe(false);
    expect(repository.updateWorkspace(conversation.id, current, { kind: "temp", hostId: "moshi-core", path: "/tmp/x" })).toBe(true);
    // Re-selecting the same local project path preserves its saved worktree binding and base commit.
    const bound = { repo: "/Users/me/repo", path: "/Users/me/wt", branch: "moshi/abc12345", base: "1111111111111111111111111111111111111111", cwd: "/Users/me/wt" };
    repository.setConversationOptions(conversation.id, { workspace: { kind: "project", hostId: "moshi-core", path: "/Users/me/wt", worktree: bound } });
    repository.setConversationOptions(conversation.id, { workspace: { kind: "project", hostId: "moshi-core", path: "/Users/me/wt" } });
    expect(repository.getConversation(conversation.id)?.workspace?.worktree).toEqual(bound);
    repository.setConversationOptions(conversation.id, { workspace: { kind: "project", hostId: "moshi-core", path: "/Users/me/other" } });
    expect(repository.getConversation(conversation.id)?.workspace?.worktree).toBeUndefined();
    repository.setConversationOptions(conversation.id, { workspace: null });
    expect(repository.getConversation(conversation.id)?.workspace).toBeUndefined();
  });

  it("round-trips worktree ownership and extension metadata without unsafe keys", () => {
    const repository = memoryRepository();
    const { conversation } = repository.createBot(draft);
    const project = { kind: "project" as const, hostId: coreHostId, path: resolve("/repo") };
    const worktree = {
      repo: project.path, path: "/worktrees/chat", branch: "feature", base: "abc1234", cwd: "/worktrees/chat/src",
      leaseNonce: "lease-1", gitAdminDir: "/repo/.git/worktrees/chat", claimedAt: "2026-12-19T00:00:00Z",
      extension: { generation: 2, flags: [false, null, { name: "keep" }] },
    };
    const unsafe = JSON.parse('{"__proto__":{"polluted":true},"constructor":1,"prototype":"bad"}');
    repository.setConversationOptions(conversation.id, {
      workspace: { ...project, worktree: {
        ...worktree, ...unsafe, extension: { ...worktree.extension, ...unsafe }, invalid: 1n,
      } },
    });
    const saved = repository.getConversation(conversation.id)!.workspace!;
    expect(saved.worktree).toStrictEqual(worktree);
    for (const key of Object.keys(unsafe)) {
      expect(Object.hasOwn(saved.worktree!, key)).toBe(false);
    }
    expect(repository.updateWorkspace(conversation.id, saved, { ...saved, isolate: false })).toBe(true);
    expect(repository.getConversation(conversation.id)?.workspace?.worktree).toStrictEqual(worktree);
  });

  it.each(["repo", "path", "branch", "base", "cwd"])("requires a nonempty string for worktree.%s", (key) => {
    const repository = memoryRepository();
    const { conversation } = repository.createBot(draft);
    const worktree: Record<string, unknown> = { repo: "/repo", path: "/wt", branch: "feature", base: "abc1234", cwd: "/wt" };
    delete worktree[key];
    for (const invalid of [worktree, { ...worktree, [key]: "" }, { ...worktree, [key]: "  " }, { ...worktree, [key]: 42 }]) {
      const updated = repository.setConversationOptions(conversation.id, {
        workspace: { kind: "project", hostId: coreHostId, path: "/repo", worktree: invalid },
      });
      expect(updated.workspace?.worktree).toBeUndefined();
    }
  });

  it("refuses an attachment with more tasks than can be linked instead of dropping some", () => {
    expect(() => parseAttachments([{ kind: "stage", id: "s", label: "大列", taskIds: Array.from({ length: 2_001 }, (_, index) => `t${index}`) }])).toThrow("分批");
    expect(parseAttachments([{ kind: "stage", id: "s", label: "列", taskIds: Array.from({ length: 500 }, (_, index) => `t${index}`) }])[0].taskIds).toHaveLength(500);
    expect(parseAttachments([{ kind: "file", id: "file:3:0:a.log", label: "a.log", context: "abc" }])).toEqual([{ kind: "file", id: "file:3:0:a.log", label: "a.log", context: "abc" }]);
    expect(() => parseAttachments([{ kind: "folder", id: "x", label: "x" }])).toThrow("无效的关联内容");
    // File text keeps its indentation and whitespace.
    expect(parseAttachments([{ kind: "file", id: "f", label: "a.py", context: "    indented\n\t\n" }])[0].context).toBe("    indented\n\t\n");
    // One budget for everything attached to a message.
    const big = (id: string) => ({ kind: "task", id, label: id, context: "字".repeat(11_000) });
    expect(() => parseAttachments([big("a"), big("b")])).toThrow("太长");
    // A long board title is shortened for display, not refused.
    expect(parseAttachments([{ kind: "task", id: "t", label: "长".repeat(500) }])[0].label).toHaveLength(200);
  });

  it("deduplicates messages by clientMessageId", () => {
    const repository = memoryRepository();
    const { conversation } = repository.createBot(draft);
    const first = repository.appendMessage({ conversationId: conversation.id, sender: "me", text: "一次", clientMessageId: "same" });
    const second = repository.appendMessage({ conversationId: conversation.id, sender: "me", text: "一次", clientMessageId: "same" });
    expect(second.created).toBe(false);
    expect(second.message.id).toBe(first.message.id);
    expect(repository.messages(conversation.id).filter((message) => message.text === "一次")).toHaveLength(1);
  });

  it("prunes the oldest messages beyond the per-conversation cap", () => {
    const repository = memoryRepository(5);
    const { conversation } = repository.createBot(draft);
    for (let index = 0; index < 8; index += 1) {
      repository.appendMessage({ conversationId: conversation.id, sender: "me", text: `m${index}` });
    }
    expect(repository.messages(conversation.id).map((message) => message.text)).toEqual(["m3", "m4", "m5", "m6", "m7"]);
    expect(repository.getConversation(conversation.id)?.messageCount).toBe(5);
  });

  it("pages older messages before an anchor", () => {
    const repository = memoryRepository();
    const { conversation } = repository.createBot(draft);
    for (let index = 0; index < 5; index += 1) {
      repository.appendMessage({ conversationId: conversation.id, sender: "me", text: `m${index}` });
    }
    const latest = repository.messages(conversation.id, { limit: 2 });
    expect(latest.map((message) => message.text)).toEqual(["m3", "m4"]);
    const older = repository.messages(conversation.id, { beforeId: latest[0].id, limit: 2 });
    expect(older.map((message) => message.text)).toEqual(["m1", "m2"]);
  });

  it("imports legacy localStorage data once and keeps it idempotent", () => {
    const repository = memoryRepository();
    const legacy = {
      bots: [
        { id: "personal-assistant", name: "个人助手", avatar: "🧭", responsibility: "r", environment: "本机", status: "idle" },
        { id: "bot-x", name: "巡检", avatar: "terminal", avatarKind: "symbol", avatarColor: "green", responsibility: "看日志", environment: "dev", custom: true },
        null,
        { id: 7 },
      ],
      conversations: [
        { id: "chat-personal-assistant", kind: "direct", name: "个人助手", memberIds: ["personal-assistant"], updatedAt: "2026-10-13T08:20:00.000Z", messages: [
          { id: "welcome-1", sender: "bot", senderId: "personal-assistant", text: "旧欢迎语", createdAt: "2026-10-13T08:20:00.000Z" },
          { id: "m-1", sender: "me", text: "帮我看看", createdAt: "2026-10-13T08:21:00.000Z" },
          "junk",
        ] },
        { id: "group-1", kind: "group", name: "协作组", memberIds: ["personal-assistant", "bot-x", "missing"], updatedAt: "2026-10-13T08:30:00.000Z", messages: [] },
        { id: "broken", kind: "group", name: "坏数据" },
      ],
    };
    expect(repository.initialize(legacy)).toBe(true);
    expect(repository.initialize(legacy)).toBe(false);
    const snapshot = repository.snapshot();
    expect(snapshot.bots.map((bot) => [bot.id, bot.avatarKind, bot.avatarColor])).toEqual([
      ["personal-assistant", "emoji", undefined],
      ["bot-x", "symbol", "green"],
    ]);
    expect(snapshot.conversations.map((conversation) => conversation.id)).toEqual(["group-1", "chat-personal-assistant"]);
    expect(snapshot.conversations[0].memberIds).toEqual(["personal-assistant", "bot-x"]);
    expect(repository.messages("chat-personal-assistant").map((message) => message.text)).toEqual(["帮我看看"]);
  });

  it.each(["zh-CN", "en"] as const)("describes the current permissions in a new Bot's %s greeting", (language) => {
    const repository = memoryRepository();
    const { conversation } = repository.createBot(draft, undefined, { language });
    const [greeting] = repository.messages(conversation.id);
    expect(greeting.text).toContain(language === "en" ? "with the current permissions" : "按当前权限启动 Agent");
    expect(greeting.text).not.toMatch(/after you approve|你确认后才开始/u);
  });

  it("seeds only the personal assistant on a fresh install", () => {
    const repository = memoryRepository();
    repository.initialize(null);
    const snapshot = repository.snapshot();
    expect(snapshot.bots.map((bot) => bot.name)).toEqual(["个人助手"]);
    expect(snapshot.conversations).toHaveLength(1);
    expect(repository.messages(snapshot.conversations[0].id)[0].text).toContain("按当前权限启动 Agent");
  });

  it("seeds the English personal assistant without rewriting it on later initialization", () => {
    const repository = memoryRepository();
    expect(repository.initialize(null, "en")).toBe(true);
    const snapshot = repository.snapshot();
    expect(snapshot.bots[0]).toMatchObject({ id: "personal-assistant", name: "Personal Assistant", environment: "Local" });
    const [conversation] = snapshot.conversations;
    const messages = repository.messages(conversation.id);
    expect(messages[0].text).toContain("with the current permissions");
    expect(JSON.stringify({ snapshot, messages })).not.toMatch(/\p{Script=Han}/u);
    expect(repository.initialize(null, "zh-CN")).toBe(false);
    expect(repository.messages(conversation.id)).toEqual(messages);
  });

  it("archives a deleted Bot and removes it from groups", () => {
    const repository = memoryRepository();
    const a = repository.createBot(draft);
    const b = repository.createBot({ ...draft, name: "测试" });
    const c = repository.createBot({ ...draft, name: "审核" });
    const group = repository.createGroup({ memberIds: [a.bot.id, b.bot.id] });
    const bigger = repository.createGroup({ memberIds: [a.bot.id, b.bot.id, c.bot.id] });
    repository.setLead(bigger.id, a.bot.id, "full");
    repository.deleteBot(a.bot.id);
    repository.deleteBot(b.bot.id);

    const snapshot = repository.snapshot();
    expect(snapshot.bots.map((bot) => bot.name)).toEqual(["审核"]);
    expect(snapshot.conversations.map((conversation) => conversation.id)).toEqual([bigger.id, c.conversation.id]);
    expect(repository.getConversation(bigger.id)).toMatchObject({ memberIds: [c.bot.id], leadLevel: "full" });
    expect(repository.getConversation(bigger.id)?.leadBotId).toBeUndefined();
    expect(repository.getConversation(group.id)).toBeUndefined();
  });

  it("validates input from the renderer", () => {
    const repository = memoryRepository();
    expect(() => repository.createBot({ ...draft, name: "  " })).toThrow("Bot 名称不能为空");
    expect(() => repository.createBot({ ...draft, avatarKind: "photo" as never })).toThrow("无效的形象类型");
    const { bot, conversation } = repository.createBot(draft);
    expect(() => repository.createGroup({ memberIds: [bot.id] })).toThrow("群聊至少需要两个 Bot");
    expect(() => repository.renameConversation(conversation.id, "x")).toThrow("只能修改群聊名称");
    expect(() => repository.appendMessage({ conversationId: "nope", sender: "me", text: "x" })).toThrow("对话不存在");
    expect(() => repository.appendMessage({ conversationId: conversation.id, sender: "me", text: "   " })).toThrow("消息不能为空");
  });

  it("keeps a custom picture only when it is a small PNG, JPEG or WebP data URL", () => {
    const repository = memoryRepository();
    const picture = `data:image/webp;base64,${"QUJD".repeat(100)}`;
    const { bot } = repository.createBot({ ...draft, avatarKind: "image", avatar: picture });
    expect(repository.getBot(bot.id)).toMatchObject({ avatarKind: "image", avatar: picture });
    expect(() => repository.createBot({ ...draft, avatarKind: "image", avatar: "data:image/svg+xml;base64,PHN2Zz4=" })).toThrow("自定义形象");
    expect(() => repository.createBot({ ...draft, avatarKind: "image", avatar: "https://example.com/a.png" })).toThrow("自定义形象");
    expect(() => repository.createBot({ ...draft, avatarKind: "image", avatar: `data:image/png;base64,${"A".repeat(300_001)}` })).toThrow("自定义形象");
  });

  it("notifies listeners about changed conversations", () => {
    const repository = memoryRepository();
    const { conversation } = repository.createBot(draft);
    const seen: string[][] = [];
    repository.onChange((ids) => seen.push(ids));
    repository.appendMessage({ conversationId: conversation.id, sender: "me", text: "hi", clientMessageId: "k" });
    repository.appendMessage({ conversationId: conversation.id, sender: "me", text: "hi", clientMessageId: "k" });
    expect(seen).toEqual([[conversation.id]]);
  });

  it("refuses to delete a Bot or group that still has unfinished work", () => {
    const core = new CoreDatabase(":memory:");
    const repository = new BotRepository(core);
    const a = repository.createBot(draft);
    const b = repository.createBot({ ...draft, name: "测试" });
    const group = repository.createGroup({ memberIds: [a.bot.id, b.bot.id] });
    core.db.prepare(`INSERT INTO executions (id, bot_id, conversation_id, host_id, target, goal, state, max_rounds, deadline_at, created_at, updated_at)
      VALUES ('e1', ?, ?, 'h', 't', 'g', 'running', 30, 'x', 'x', 'x')`).run(b.bot.id, group.id);
    expect(() => repository.deleteBot(b.bot.id)).toThrow("还有正在推进的任务");
    expect(() => repository.deleteConversation(group.id)).toThrow("还有正在推进的任务");
    core.db.prepare("UPDATE executions SET state = 'done'").run();
    repository.deleteConversation(group.id);
    repository.deleteBot(b.bot.id);
  });

  it("rolls back only the inner part of a nested transaction that failed", () => {
    const core = new CoreDatabase(":memory:");
    core.transaction(() => {
      core.db.prepare("INSERT INTO meta (key, value) VALUES ('outer', '1')").run();
      try {
        core.transaction(() => {
          core.db.prepare("INSERT INTO meta (key, value) VALUES ('inner', '1')").run();
          throw new Error("inner failed");
        });
      } catch {
        // handled by the outer transaction
      }
    });
    expect(core.db.prepare("SELECT key FROM meta ORDER BY key").all()).toEqual([{ key: "outer" }]);
  });
});

describe("animal avatars", () => {
  it("gives every Bot an animal picture once, a different one each, and remembers what they had", () => {
    const core = new CoreDatabase(":memory:");
    const repository = new BotRepository(core);
    repository.initialize(undefined);
    const rocket = repository.createBot(draft).bot;
    const symbol = repository.createBot({ ...draft, name: "数据", avatar: "sparkles", avatarKind: "symbol" }).bot;
    const picture = repository.createBot({ ...draft, name: "图", avatar: `data:image/png;base64,${"QUJD".repeat(50)}`, avatarKind: "image" }).bot;
    const fox = repository.createBot({ ...draft, name: "狐狸", avatar: "fox", avatarKind: "animal" }).bot;
    // Archived Bots change too, so one restored later is not the odd one out.
    repository.deleteBot(picture.id);

    expect(repository.adoptAnimalAvatars()).toBe(3);
    const all = (core.db.prepare("SELECT id, avatar, avatar_kind FROM bots").all() as Array<{ id: string; avatar: string; avatar_kind: string }>);
    expect(all.every((row) => row.avatar_kind === "animal")).toBe(true);
    expect(new Set(all.map((row) => row.avatar)).size).toBe(all.length);
    expect(all.find((row) => row.id === fox.id)?.avatar).toBe("fox");
    const saved = JSON.parse((core.db.prepare("SELECT value FROM meta WHERE key = 'bot_animal_avatars'").get() as { value: string }).value);
    expect(saved.previous[rocket.id]).toEqual({ avatar: "🚀", avatarKind: "emoji" });
    expect(saved.previous[symbol.id]).toEqual({ avatar: "sparkles", avatarKind: "symbol" });
    expect(saved.previous[picture.id]).toEqual({ avatarKind: "image" });
    expect(saved.previous[fox.id]).toBeUndefined();

    // Only once: a look chosen afterwards stays.
    repository.updateBot(rocket.id, { ...draft, avatar: "🧪", avatarKind: "emoji" });
    expect(repository.adoptAnimalAvatars()).toBe(0);
    expect(repository.getBot(rocket.id)).toMatchObject({ avatar: "🧪", avatarKind: "emoji" });
  });

  it("seeds the personal assistant as an animal, accepts only known animals, and shows an unknown one as an initial", () => {
    const core = new CoreDatabase(":memory:");
    const repository = new BotRepository(core);
    repository.initialize(undefined);
    expect(repository.getBot("personal-assistant")).toMatchObject({ avatarKind: "animal", avatar: "owl" });
    expect(() => repository.createBot({ ...draft, avatar: "dragon", avatarKind: "animal" as never })).toThrow("没有这个动物形象");
    core.db.prepare("UPDATE bots SET avatar = 'dragon' WHERE id = 'personal-assistant'").run();
    expect(repository.getBot("personal-assistant")).toMatchObject({ avatarKind: "monogram", avatar: "" });
  });
});

describe("task threads", () => {
  function withGroup() {
    let clock = Date.parse("2026-10-28T10:00:00.000Z");
    const repository = new BotRepository(new CoreDatabase(":memory:"), () => new Date(clock += 1_000));
    const a = repository.createBot({ ...draft, name: "甲" }).bot;
    const b = repository.createBot({ ...draft, name: "乙" }).bot;
    const group = repository.createGroup({ name: "pxf", memberIds: [a.id, b.id] });
    repository.setLead(group.id, a.id, "auto");
    return { repository, group, a, b };
  }

  it("gives a task one thread that takes the conversation's settings and stays out of the list", () => {
    const { repository, group, a } = withGroup();
    repository.setConversationOptions(group.id, { workspace: { kind: "project", hostId: coreHostId, path: "/tmp/pxf" } });
    const { thread, created } = repository.createThread(group.id, { id: "task-1", title: "修复 NaN 值读取" });
    expect(created).toBe(true);
    expect(thread).toMatchObject({ kind: "group", name: "修复 NaN 值读取", parentId: group.id, taskId: "task-1", leadBotId: a.id, leadLevel: "auto",
      memberIds: group.memberIds, workspace: { kind: "project", path: resolve("/tmp/pxf") } });
    expect(repository.createThread(group.id, { id: "task-1", title: "别的名字" })).toEqual({ thread: expect.objectContaining({ id: thread.id }), created: false });
    expect(repository.snapshot().conversations.map((conversation) => conversation.id)).not.toContain(thread.id);
    expect(repository.threads(group.id).map((row) => row.id)).toEqual([thread.id]);
    // Settings changed from inside the thread are the conversation's.
    repository.setLead(thread.id, a.id, "full");
    expect(repository.getConversation(group.id)?.leadLevel).toBe("full");
    expect(repository.getConversation(thread.id)?.leadLevel).toBe("full");
    expect(() => repository.createThread(thread.id, { id: "task-2", title: "套娃" })).toThrow(/不能再关联/u);
  });

  it("keeps a thread's worktree its own and a temporary directory the conversation's", () => {
    const { repository, group } = withGroup();
    const thread = repository.createThread(group.id, { id: "task-1", title: "t" }).thread;
    expect(repository.updateWorkspace(thread.id, undefined, { kind: "temp", hostId: coreHostId, path: "/tmp/ws/pxf" })).toBe(true);
    expect(repository.getConversation(group.id)?.workspace).toEqual({ kind: "temp", hostId: coreHostId, path: resolve("/tmp/ws/pxf") });
    repository.setConversationOptions(group.id, { workspace: { kind: "project", hostId: coreHostId, path: "/tmp/pxf" } });
    const project = repository.getConversation(thread.id)!.workspace!;
    const worktree = { repo: resolve("/tmp/pxf"), path: resolve("/wt/pxf-t"), branch: "moshi/t", base: "abc", cwd: resolve("/wt/pxf-t") };
    expect(repository.updateWorkspace(thread.id, project, { ...project, worktree })).toBe(true);
    expect(repository.getConversation(thread.id)?.workspace?.worktree).toEqual(worktree);
    expect(repository.getConversation(group.id)?.workspace?.worktree).toBeUndefined();
    // Another project for the conversation leaves the old worktree behind.
    repository.setConversationOptions(group.id, { workspace: { kind: "project", hostId: coreHostId, path: "/tmp/other" } });
    expect(repository.getConversation(thread.id)?.workspace).toEqual({ kind: "project", hostId: coreHostId, path: resolve("/tmp/other") });
  });

  it("queues threads that wait for the user in the order they got there", () => {
    const { repository, group } = withGroup();
    const first = repository.createThread(group.id, { id: "task-1", title: "一" }).thread;
    const second = repository.createThread(group.id, { id: "task-2", title: "二" }).thread;
    repository.appendMessage({ conversationId: second.id, sender: "system", text: "完成", meta: { kind: "report", executionId: "e2" } });
    repository.appendMessage({ conversationId: first.id, sender: "system", text: "要批准", meta: { kind: "approval", executionId: "e1", approvalId: "a1" } });
    const queued = () => repository.threads(group.id).filter((row) => row.reviewState === "queued").sort((x, y) => x.queuedAt!.localeCompare(y.queuedAt!)).map((row) => row.title);
    expect(queued()).toEqual(["二", "一"]);
    // Another card keeps its place; an answered approval or a plain reply does not queue.
    repository.appendMessage({ conversationId: second.id, sender: "system", text: "又一个", meta: { kind: "question", executionId: "e2" } });
    expect(queued()).toEqual(["二", "一"]);
    repository.reviewThread(second.id, "skip");
    expect(queued()).toEqual(["一", "二"]);
    repository.appendMessage({ conversationId: first.id, sender: "me", text: "允许" });
    expect(queued()).toEqual(["二"]);
    repository.appendMessage({ conversationId: first.id, sender: "system", text: "已批准", meta: { kind: "approval", executionId: "e1", approvalId: "a1", decision: "approved" } });
    expect(queued()).toEqual(["二"]);
    repository.reviewThread(second.id, "close");
    expect(repository.thread(second.id)?.reviewState).toBe("closed");
    expect(queued()).toEqual([]);
    repository.queueReview(first.id);
    expect(queued()).toEqual(["一"]);
    repository.clearReview(first.id);
    expect(queued()).toEqual([]);
  });

  it("removes a conversation's threads with it", () => {
    const { repository, group } = withGroup();
    const thread = repository.createThread(group.id, { id: "task-1", title: "t" }).thread;
    repository.appendMessage({ conversationId: thread.id, sender: "me", text: "开始" });
    repository.deleteConversation(group.id);
    expect(repository.getConversation(thread.id)).toBeUndefined();
    expect(repository.messages(thread.id)).toEqual([]);
  });
});

describe("Orca-aligned new Bot defaults", () => {
  it("inherits defaultBrainProvider and defaultApprovalLevel when creating a Bot, letting draft.defaultAgent override the provider", () => {
    const repository = memoryRepository();
    const inherited = repository.createBot(draft, undefined, { defaultBrainProvider: "claude", defaultApprovalLevel: "full" });
    expect(inherited.conversation.brainProvider).toBe("claude");
    expect(inherited.conversation.approvalLevel).toBe("full");

    const explicit = repository.createBot(
      { ...draft, name: "定向", defaultAgent: "codex" },
      undefined,
      { defaultBrainProvider: "claude", defaultApprovalLevel: "full" },
    );
    expect(explicit.conversation.brainProvider).toBe("codex");
    expect(explicit.conversation.approvalLevel).toBe("full");
  });
});
