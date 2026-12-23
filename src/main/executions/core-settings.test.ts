import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CoreDatabase } from "../core/database";
import { defaultPluginModelSettings } from "../../shared/plugins/plugin-model-settings";
import { ExecutionStore, parseProxy } from "./ExecutionStore";

describe("core settings", () => {
  it("stores the proxy for the local Codex and keeps it empty by default", () => {
    const store = new ExecutionStore(new CoreDatabase(":memory:"));
    expect(store.settings().proxy).toBe("");
    expect(store.saveSettings({ maxDurationHours: 8, maxRounds: 30, preventSleep: true, launchAtLogin: true, proxy: " http://127.0.0.1:7890 " }).proxy).toBe("http://127.0.0.1:7890");
    expect(store.settings().launchAtLogin).toBe(true);
    expect(store.settings().proxy).toBe("http://127.0.0.1:7890");
    // Settings saved by older versions have no proxy field.
    expect(store.saveSettings({ maxDurationHours: 8, maxRounds: 30, preventSleep: true }).proxy).toBe("");
    expect(store.settings().launchAtLogin).toBe(false);
  });

  it("keeps the cross-review spec; blank means the default and older clients leave it alone", () => {
    const store = new ExecutionStore(new CoreDatabase(":memory:"));
    const base = { maxDurationHours: 8, maxRounds: 30, preventSleep: true };
    expect(store.settings().reviewSpec).toContain("只把 P0、P1 当作必须修的问题");
    expect(store.saveSettings({ ...base, reviewSpec: "  只修 P0，最多 2 轮  " }).reviewSpec).toBe("只修 P0，最多 2 轮");
    expect(store.saveSettings(base).reviewSpec).toBe("只修 P0，最多 2 轮");
    expect(store.saveSettings({ ...base, reviewSpec: "   " }).reviewSpec).toContain("只把 P0、P1");
    expect(() => store.saveSettings({ ...base, reviewSpec: "x".repeat(20_001) })).toThrow(/太长/u);
  });

  it("keeps the user's dispatch rules: none by default, blank stays blank, older clients leave them alone", () => {
    const store = new ExecutionStore(new CoreDatabase(":memory:"));
    const base = { maxDurationHours: 8, maxRounds: 30, preventSleep: true };
    expect(store.settings().dispatchRules).toBe("");
    expect(store.saveSettings({ ...base, dispatchRules: "  push 前先问我  " }).dispatchRules).toBe("push 前先问我");
    expect(store.saveSettings(base).dispatchRules).toBe("push 前先问我");
    expect(store.saveSettings({ ...base, dispatchRules: "   " }).dispatchRules).toBe("");
    expect(() => store.saveSettings({ ...base, dispatchRules: "x".repeat(6_001) })).toThrow(/太长/u);
    expect(() => store.saveSettings({ ...base, dispatchRules: 3 })).toThrow(/派活规则/u);
  });

  it("keeps the model plugins use: DeepSeek until changed, kept across a reopen, left alone by clients that do not know it", () => {
    const dir = mkdtempSync(join(tmpdir(), "moshi-core-plugin-model-"));
    const dbs: CoreDatabase[] = [];
    try {
      const path = join(dir, "core.sqlite");
      const first = new CoreDatabase(path);
      dbs.push(first);
      const store = new ExecutionStore(first);
      const base = { maxDurationHours: 8, maxRounds: 30, preventSleep: true };
      expect(store.settings().pluginModel).toEqual(defaultPluginModelSettings);
      const chosen = { provider: "openai", models: { deepseek: "", openai: " gpt-4o-mini ", custom: "" }, customBaseUrl: "" };
      expect(store.saveSettings({ ...base, pluginModel: chosen }).pluginModel).toEqual({ ...chosen, models: { ...chosen.models, openai: "gpt-4o-mini" } });
      expect(store.saveSettings(base).pluginModel.provider).toBe("openai");
      const second = new CoreDatabase(path);
      dbs.push(second);
      const reopened = new ExecutionStore(second);
      expect(reopened.settings().pluginModel).toEqual({ provider: "openai", models: { deepseek: "", openai: "gpt-4o-mini", custom: "" }, customBaseUrl: "" });
      expect(() => reopened.saveSettings({ ...base, pluginModel: { provider: "custom", customBaseUrl: "https://u:p@llm.example.com/v1" } })).toThrow(/账号密码/u);
      expect(() => reopened.saveSettings({ ...base, pluginModel: { provider: "gemini" } })).toThrow(/服务商/u);
      expect(reopened.settings().pluginModel.provider).toBe("openai");
      // Only the choice and names are in the row; a key-like extra field is not kept.
      reopened.saveSettings({ ...base, pluginModel: { provider: "custom", models: { custom: "qwen2.5:7b" }, customBaseUrl: "http://127.0.0.1:11434/v1", apiKey: "test-key-fake-should-not-stay" } });
      const row = reopened["core"].db.prepare("SELECT value FROM settings WHERE key = 'pluginModel'").get() as { value: string };
      expect(JSON.parse(row.value)).toEqual({ provider: "custom", models: { deepseek: "", openai: "gpt-4o-mini", custom: "qwen2.5:7b" }, customBaseUrl: "http://127.0.0.1:11434/v1" });
      expect(row.value).not.toContain("test-key-fake");
    } finally {
      for (const db of dbs) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a database last saved by 0.7.3 (no pluginModel row) as DeepSeek", () => {
    const core = new CoreDatabase(":memory:");
    // The rows 0.7.3's saveSettings writes: exactly these four keys.
    for (const [key, value] of Object.entries({ maxDurationHours: 6, maxRounds: 20, preventSleep: false, proxy: "" })) {
      core.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(key, JSON.stringify(value));
    }
    const settings = new ExecutionStore(core).settings();
    expect(settings.pluginModel).toEqual(defaultPluginModelSettings);
    expect(settings).toMatchObject({ maxDurationHours: 6, maxRounds: 20, preventSleep: false });
  });

  it("accepts only http(s) and unauthenticated socks proxy URLs", () => {
    expect(parseProxy("socks5h://proxy.local:1080")).toBe("socks5h://proxy.local:1080");
    expect(parseProxy("socks4://127.0.0.1:1080")).toBe("socks4://127.0.0.1:1080");
    expect(parseProxy("http://user:pw@proxy.local:8080")).toBe("http://user:pw@proxy.local:8080");
    expect(parseProxy("")).toBe("");
    for (const bad of ["127.0.0.1:7890", "ftp://p:1", "http://", "http://a b:1", 42]) expect(() => parseProxy(bad)).toThrow(/代理地址/u);
    expect(() => parseProxy("socks5h://user:pw@proxy.local:1080")).toThrow(/SOCKS 代理暂不支持/u);
  });

  it("persists proxy bypass rules and local terminal proxy toggle with backwards-compatible defaults", () => {
    const store = new ExecutionStore(new CoreDatabase(":memory:"));
    const base = { maxDurationHours: 8, maxRounds: 30, preventSleep: true };
    expect(store.settings().proxyBypassRules).toBe("");
    expect(store.settings().proxyLocalTerminals).toBe(true);
    const saved = store.saveSettings({
      ...base,
      proxy: "http://127.0.0.1:7890",
      proxyBypassRules: "localhost, *.internal\ncorp.local",
      proxyLocalTerminals: false,
    });
    expect(saved.proxyBypassRules).toBe("localhost;*.internal;corp.local");
    expect(saved.proxyLocalTerminals).toBe(false);
    // Older clients omitting the new fields keep existing values.
    const untouched = store.saveSettings({ ...base, proxy: "http://127.0.0.1:7890" });
    expect(untouched.proxyBypassRules).toBe("localhost;*.internal;corp.local");
    expect(untouched.proxyLocalTerminals).toBe(false);
  });
});

describe("upgrading to card ticking (schema v7)", () => {
  it("changes no card for executions finished before, and keeps chat-attached tasks as links only", () => {
    const dir = mkdtempSync(join(tmpdir(), "moshi-core-v7-"));
    const dbs: CoreDatabase[] = [];
    try {
      const path = join(dir, "core.sqlite");
      const before = new CoreDatabase(path);
      dbs.push(before);
      const store = new ExecutionStore(before);
      const base = { botId: "b", conversationId: "c", hostId: "h", target: "t", goal: "g", queueOrder: 0, dispatchedBy: "user" };
      const board = store.create({ ...base, taskId: "card" });
      const chat = store.create({ ...base, taskId: "ctx", linkedTaskIds: ["ctx"] });
      const running = store.create({ ...base, taskId: "later" });
      before.db.exec(`UPDATE executions SET state = 'done' WHERE id IN ('${board.id}', '${chat.id}')`);
      // As a v6 database left them: no tick events, the chat task stored as the card.
      before.db.exec("DELETE FROM execution_events WHERE kind = 'task_completed'");
      before.db.exec("DROP TABLE task_links");
      before.db.exec("ALTER TABLE conversations DROP COLUMN linked_targets_json");
      before.db.exec("ALTER TABLE conversations DROP COLUMN brain_model");
      before.db.exec("ALTER TABLE conversations DROP COLUMN brain_provider");
      before.db.exec("ALTER TABLE executions DROP COLUMN mode");
      before.db.exec("ALTER TABLE executions DROP COLUMN activity_json");
      before.db.exec("ALTER TABLE executions DROP COLUMN current_work_item_id");
      before.db.exec("ALTER TABLE executions DROP COLUMN work_items_json");
      before.db.exec("ALTER TABLE executions DROP COLUMN workflow");
      before.db.exec("DROP TABLE bot_item_seen; DROP TABLE bot_item_events; DROP TABLE bot_item_links; DROP TABLE bot_items; DROP TABLE bot_memories; DROP TABLE group_budgets; DROP INDEX conversations_one_thread_per_task; DROP INDEX conversations_by_parent; ALTER TABLE conversations DROP COLUMN read_at; ALTER TABLE conversations DROP COLUMN review_queued_at; ALTER TABLE conversations DROP COLUMN review_state; ALTER TABLE conversations DROP COLUMN task_id; ALTER TABLE conversations DROP COLUMN parent_id; ALTER TABLE conversations DROP COLUMN workspace_json; ALTER TABLE bots DROP COLUMN reasoning_effort; ALTER TABLE bots DROP COLUMN model; ALTER TABLE bots DROP COLUMN default_agent; ALTER TABLE executions DROP COLUMN worktree_json");
      before.db.exec("DROP TABLE agent_runtime_events");
      before.db.exec("DROP TABLE bot_schedule_runs");
      before.db.exec("DROP INDEX executions_queue");
      before.db.exec("DROP TABLE bot_schedules");
      before.db.exec("DROP TABLE mobile_bot_creations");
      before.db.exec("DROP TABLE bot_handoffs");
      before.db.exec("DROP TABLE agent_session_owners");
      before.db.exec("DROP TABLE agent_sessions");
      before.db.exec("ALTER TABLE executions DROP COLUMN native_session_id");
      before.db.exec("ALTER TABLE executions DROP COLUMN native_cwd");
      before.db.exec("ALTER TABLE executions DROP COLUMN transport");
      before.db.exec("PRAGMA user_version = 6");
      before.close();

      const afterDb = new CoreDatabase(path);
      dbs.push(afterDb);
      const after = new ExecutionStore(afterDb);
      expect(after.doneWithUntickedTask()).toEqual([]);
      expect(after.get(chat.id)).toMatchObject({ linkedTaskIds: ["ctx"] });
      expect(after.get(chat.id)?.taskId).toBeUndefined();
      expect(after.get(board.id)?.taskId).toBe("card");
      // One still running when upgrading is ticked when it finishes, as usual.
      expect(after.get(running.id)?.taskId).toBe("later");
      // The latest execution of each task is filled in from the history (no conversation rows here, so read the table).
      const checkDb = new CoreDatabase(path);
      dbs.push(checkDb);
      const links = checkDb.db.prepare("SELECT task_id, execution_id FROM task_links ORDER BY task_id").all();
      expect(links).toEqual([
        { task_id: "card", execution_id: board.id },
        { task_id: "ctx", execution_id: chat.id },
        { task_id: "later", execution_id: running.id },
      ]);
    } finally {
      for (const db of dbs) { try { db.close(); } catch { /* already closed */ } }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
