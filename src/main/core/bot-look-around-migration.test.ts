import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BotLookAroundStore } from "../bots/bot-look-around-store";
import { botLookAroundSchemaVersion, coreSchemaVersion, CoreDatabase } from "./database";

describe("bot look-around migration", () => {
  it("adds the look-around tables and keeps every Bot, chat and item as it was", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-look-around-"));
    const path = join(directory, "core.sqlite");
    try {
      const before = new CoreDatabase(path);
      // The database as it was just before look around arrived.
      before.db.exec(`DROP TABLE bot_look_around; DROP TABLE bot_look_around_runs; PRAGMA user_version = ${botLookAroundSchemaVersion - 1};`);
      const at = "2026-11-01T00:00:00.000Z";
      before.db.prepare("INSERT INTO bots (id, name, avatar, avatar_kind, responsibility, created_at, updated_at) VALUES ('bot-1', '小助手', 'fox', 'animal', '帮忙', ?, ?)").run(at, at);
      before.db.prepare("INSERT INTO conversations (id, kind, name, created_at, updated_at) VALUES ('c-1', 'direct', '小助手', ?, ?)").run(at, at);
      before.db.prepare("INSERT INTO conversation_members (conversation_id, bot_id, position) VALUES ('c-1', 'bot-1', 0)").run();
      before.db.prepare(`INSERT INTO bot_items (uid, number, owner_bot_id, conversation_id, title, status, last_activity_at, created_at, updated_at)
        VALUES ('u-1', 1, 'bot-1', 'c-1', '发布', 'working', 1, 1, 1)`).run();
      before.close();

      const after = new CoreDatabase(path);
      expect(after.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
      expect(after.db.prepare("SELECT name FROM bots").all()).toEqual([{ name: "小助手" }]);
      expect(after.db.prepare("SELECT title, status FROM bot_items").all()).toEqual([{ title: "发布", status: "working" }]);
      const store = new BotLookAroundStore(after, () => 1_000);
      // Existing Bots start with look around off.
      expect(store.setting("bot-1").on).toBe(false);
      expect(store.saveSetting("bot-1", { on: true }).on).toBe(true);
      expect(store.botsOn()).toEqual(["bot-1"]);
      after.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
