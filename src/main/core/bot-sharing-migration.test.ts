import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BotComputerStore } from "../bots/bot-computers";
import { BotShareStore } from "../bots/sharing/bot-share-store";
import { botSharingSchemaVersion, coreSchemaVersion, CoreDatabase } from "./database";

describe("bot sharing migration", () => {
  it("adds sharing and computers and keeps every Bot as it was, working where it did", () => {
    const directory = mkdtempSync(join(tmpdir(), "moshi-sharing-migration-"));
    const path = join(directory, "core.sqlite");
    try {
      const before = new CoreDatabase(path);
      // The database as it was just before sharing arrived.
      before.db.exec(`DROP TABLE bot_shared_from; DROP TABLE bot_exports; DROP TABLE bot_computers; PRAGMA user_version = ${botSharingSchemaVersion - 1};`);
      const at = "2026-11-01T00:00:00.000Z";
      before.db.prepare("INSERT INTO bots (id, name, avatar, avatar_kind, responsibility, run_host_id, created_at, updated_at) VALUES ('bot-1', '小助手', 'fox', 'animal', '帮忙', 'build', ?, ?)").run(at, at);
      before.db.prepare("INSERT INTO bot_souls (bot_id, text, updated_at) VALUES ('bot-1', '# 小助手', ?)").run(at);
      before.close();

      const after = new CoreDatabase(path);
      expect(after.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: coreSchemaVersion });
      expect(after.db.prepare("SELECT name, run_host_id FROM bots").all()).toEqual([{ name: "小助手", run_host_id: "build" }]);
      expect(after.db.prepare("SELECT text FROM bot_souls").all()).toEqual([{ text: "# 小助手" }]);
      // An existing Bot has no computer of its own (its old run host is not one): it works where it did.
      const computers = new BotComputerStore(after);
      expect(computers.get("bot-1")).toBeUndefined();
      computers.set("bot-1", "moshi-core");
      expect(computers.all()).toEqual([{ botId: "bot-1", hostId: "moshi-core" }]);
      const shares = new BotShareStore(after);
      expect(shares.sharedFrom("bot-1")).toBeNull();
      shares.recordExport({ botId: "bot-1", fileName: "小助手.moshibot", bytes: 10, parts: { skills: 0, memory: 0, schedules: 0, avatar: true, hosts: false } });
      expect(shares.exports("bot-1")).toHaveLength(1);
      after.close();
      // Opening again replays nothing and keeps what was written.
      const again = new CoreDatabase(path);
      expect(new BotComputerStore(again).get("bot-1")).toBe("moshi-core");
      again.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
