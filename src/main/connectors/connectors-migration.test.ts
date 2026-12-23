import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { coreSchemaVersion, connectorsSchemaVersion, CoreDatabase } from "../core/database";
import { BotItemStore } from "../bots/BotItemStore";
import { ConnectorStore } from "./ConnectorStore";

const TABLES = ["bot_webhook_deliveries", "connector_settings", "bot_connector_settings", "bot_access_policies", "bot_access_requests", "bot_webhooks", "bot_webhook_calls", "forge_watches", "github_orgs", "gitlab_hosts", "forge_posted"];

describe("connectors migration", () => {
  it("adds the connector tables to an existing database and keeps its Bots and items", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-connectors-"));
    const path = join(directory, "core.sqlite");
    try {
      const before = new CoreDatabase(path);
      before.db.exec(`${TABLES.map((table) => `DROP TABLE ${table};`).join(" ")} PRAGMA user_version = ${connectorsSchemaVersion - 1};`);
      const at = "2026-11-01T00:00:00.000Z";
      before.db.prepare("INSERT INTO bots (id, name, avatar, avatar_kind, responsibility, created_at, updated_at) VALUES ('bot-1', '发布检查', 'fox', 'animal', '', ?, ?)").run(at, at);
      before.db.prepare(`INSERT INTO bot_items (uid, number, owner_bot_id, conversation_id, title, status, last_activity_at, created_at, updated_at)
        VALUES ('i-1', 1, 'bot-1', 'c-1', '修登录', 'working', 1, 1, 1)`).run();
      before.close();

      const after = new CoreDatabase(path);
      expect(after.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
      expect(after.db.prepare("SELECT name FROM bots").all()).toEqual([{ name: "发布检查" }]);
      const items = new BotItemStore(after, { botName: () => "发布检查", conversation: () => ({ kind: "direct", title: "c" }), execution: () => undefined, task: () => undefined });
      expect(items.get("i-1")?.title).toBe("修登录");
      // Moshi's note from a connector goes on the item's activity as Moshi's own.
      expect(items.noteFromMoshi("i-1", "github", "GitHub：PR acme/app#41 已合并")).toMatch(/^e\d+$/u);
      expect(items.show("i-1").events.at(-1)).toMatchObject({ kind: "commented", actor: { kind: "moshi", why: "github" }, data: { text: "GitHub：PR acme/app#41 已合并" } });
      expect(items.noteFromMoshi("gone", "github", "x")).toBeNull();
      const store = new ConnectorStore(after);
      expect(store.settings()).toEqual({ webhooks: { enabled: false, lan: false, port: 47821 }, forgeEvents: true, pollMinutes: 5 });
      expect(store.policy("bot-1")).toMatchObject({ bots: "allow", webhooks: "allow", github: "listed", gitlab: "listed", people: [] });
      after.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
