import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BotMemoryStore } from "../bots/BotMemory";
import { BotSoulStore } from "../bots/bot-soul-store";
import { botCoreSchemaVersion, coreSchemaVersion, CoreDatabase } from "./database";

/** The database as it was just before the soul, memory topics and journal arrived. */
function rollBack(core: CoreDatabase): void {
  core.db.exec(`
    DROP TABLE bot_souls; DROP TABLE bot_memory_history; DROP TABLE bot_journal; DROP TABLE bot_tidy_ups;
    DROP INDEX bot_memories_by_topic; ALTER TABLE bot_memories DROP COLUMN topic;
    PRAGMA user_version = ${botCoreSchemaVersion - 1};
  `);
}

describe("bot core migration", () => {
  it("keeps every Bot and its notebook, and gives each Bot its responsibility as its soul", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-bot-core-"));
    const path = join(directory, "core.sqlite");
    try {
      const before = new CoreDatabase(path);
      rollBack(before);
      const at = "2026-11-01T00:00:00.000Z";
      const bots = [
        ["bot-1", "发布检查", "负责发布前的检查。\n\n每次先看 CI，再看 changelog。"],
        ["bot-2", "代码审查", "审 PR，只报告能复现的问题"],
        ["bot-3", "通用助手", "等待你分配职责"],
        ["bot-4", "空白", ""],
        ["bot-5", "依赖", "升级依赖"],
        ["bot-6", "文档", "维护文档"],
        ["bot-7", "运维", "看日志"],
        ["bot-8", "旧 Bot", "已经删掉的"],
      ];
      const insertBot = before.db.prepare("INSERT INTO bots (id, name, avatar, avatar_kind, responsibility, created_at, updated_at, archived_at) VALUES (?, ?, 'fox', 'animal', ?, ?, ?, ?)");
      for (const [id, name, responsibility] of bots) insertBot.run(id, name, responsibility, at, at, id === "bot-8" ? at : null);
      const insertMemory = before.db.prepare("INSERT INTO bot_memories (id, bot_id, text, source, conversation_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
      insertMemory.run("m-1", "bot-1", "用户喜欢简短的回复", "bot", "c-1", at, at);
      insertMemory.run("m-2", "bot-1", "周报发给 alice", "user", null, at, "2026-11-02T00:00:00.000Z");
      insertMemory.run("m-3", "bot-2", "项目用 npm", "bot", "c-2", at, at);
      before.close();

      const after = new CoreDatabase(path);
      expect(after.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
      expect(after.db.prepare("SELECT COUNT(*) AS count FROM bots").get()).toEqual({ count: 8 });
      const souls = new BotSoulStore(after);
      expect(souls.get("bot-1").text).toBe("负责发布前的检查。\n\n每次先看 CI，再看 changelog。");
      expect(souls.get("bot-1").description).toBe("负责发布前的检查。");
      expect(souls.get("bot-2").text).toBe("审 PR，只报告能复现的问题");
      // The placeholder a Bot was given when nobody wrote its responsibility is not a soul.
      expect(souls.get("bot-3").text).toBe("");
      expect(souls.get("bot-4").text).toBe("");
      expect(souls.get("bot-8").text).toBe("已经删掉的");
      expect(after.db.prepare("SELECT COUNT(*) AS count FROM bot_souls").get()).toEqual({ count: 8 });

      const memory = new BotMemoryStore(after);
      expect(memory.list("bot-1").map((entry) => [entry.id, entry.text, entry.source, entry.conversationId, entry.topic])).toEqual([
        ["m-2", "周报发给 alice", "user", undefined, undefined],
        ["m-1", "用户喜欢简短的回复", "bot", "c-1", undefined],
      ]);
      expect(memory.list("bot-2").map((entry) => entry.text)).toEqual(["项目用 npm"]);
      // A responsibility edited after the migration no longer changes the soul.
      after.db.prepare("UPDATE bots SET responsibility = '别的' WHERE id = 'bot-2'").run();
      expect(souls.get("bot-2").text).toBe("审 PR，只报告能复现的问题");
      after.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("replays on a database rolled back past it without losing saved souls", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-bot-core-replay-"));
    const path = join(directory, "core.sqlite");
    try {
      const before = new CoreDatabase(path);
      before.db.prepare("INSERT INTO bots (id, name, avatar, responsibility, created_at, updated_at) VALUES ('b1', 'b', '', '旧的职责', 't', 't')").run();
      new BotSoulStore(before).save("b1", "用户写的灵魂");
      // An older line's tables stay; only the version and the topic column go back.
      before.db.exec(`DROP INDEX bot_memories_by_topic; ALTER TABLE bot_memories DROP COLUMN topic; PRAGMA user_version = ${botCoreSchemaVersion - 1};`);
      before.close();
      const after = new CoreDatabase(path);
      expect(new BotSoulStore(after).get("b1").text).toBe("用户写的灵魂");
      after.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
