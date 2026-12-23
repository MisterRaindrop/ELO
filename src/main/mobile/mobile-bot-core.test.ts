import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppSnapshot } from "../../shared/contracts";
import { BotMemoryStore } from "../bots/BotMemory";
import { BotRepository } from "../bots/BotRepository";
import { createBotCore } from "../bots/bot-core";
import { CoreDatabase } from "../core/database";
import type { BotSupervisor } from "../executions/BotSupervisor";
import type { ExecutionStore } from "../executions/ExecutionStore";
import { BotScheduleStore } from "../schedules/BotScheduleStore";
import { MobileBots } from "./mobile-bots";
import { mobileCommands, mobileReadCommands } from "./protocol";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup(withCore = true) {
  const root = mkdtempSync(join(tmpdir(), "moshi-mobile-core-"));
  roots.push(root);
  const core = new CoreDatabase(":memory:");
  const bots = new BotRepository(core);
  const botCore = createBotCore({ core, repository: bots, memory: new BotMemoryStore(core), skillsRoot: root });
  const supervisor = { replying: () => [], workingConversations: () => new Set<string>(), threadSummaries: () => [] } as unknown as BotSupervisor;
  const executions = { list: () => [], active: () => [] } as unknown as ExecutionStore;
  const workspace = () => ({ hosts: [], tasks: [], stages: [] }) as unknown as AppSnapshot;
  const bridge = new MobileBots(bots, supervisor, executions, new BotScheduleStore(core), workspace, async () => "GPT", async () => [], undefined, undefined, withCore ? botCore : undefined);
  const { bot } = bots.createBot({ name: "发布", avatar: "fox", avatarKind: "animal", responsibility: "管发布", environment: "Mac" });
  return { bots, botCore, bridge, botId: bot.id };
}

describe("paired iPhone: a Bot's soul, memory, journal and skills", () => {
  it("reads and saves the soul without replacing the role", () => {
    const t = setup();
    expect(t.bridge.soul({ botId: t.botId })).toMatchObject({ text: "" });
    expect(t.bridge.saveSoul({ botId: t.botId, text: "# 发布\n\n只管发布前检查。" })).toMatchObject({ description: "只管发布前检查。" });
    expect(t.bots.getBot(t.botId)?.responsibility).toBe("管发布");
    expect(() => t.bridge.soul({ botId: "bot-nobody" })).toThrow(/不存在/u);
  });

  it("edits memory by topic, lists its history and undoes a change", () => {
    const t = setup();
    const entry = t.bridge.saveMemory({ botId: t.botId, text: "tag 用 v 开头", topic: "发布" });
    expect(t.bridge.memory({ botId: t.botId }).topics).toEqual([{ name: "", count: 0 }, { name: "发布", count: 1 }]);
    t.bridge.moveMemory({ botId: t.botId, id: entry.id, topic: "" });
    t.bridge.saveMemory({ botId: t.botId, id: entry.id, text: "tag 一律用 v 开头" });
    const history = t.bridge.memoryHistory({ botId: t.botId });
    expect(history.map((row) => row.changes[0].op)).toEqual(["update", "move", "add"]);
    expect(t.bridge.undoMemoryHistory({ botId: t.botId, id: history[0].id })).toEqual({ kept: 0 });
    expect(t.bridge.memory({ botId: t.botId }).entries[0].text).toBe("tag 用 v 开头");
    t.bridge.deleteMemory({ botId: t.botId, id: entry.id });
    expect(t.bridge.memory({ botId: t.botId }).entries).toEqual([]);
  });

  it("pages the journal and edits skills without sending the Mac's paths", () => {
    const t = setup();
    for (const day of [1, 2, 3]) t.botCore.journal.record({ botId: t.botId, source: { kind: "execution", id: `e${day}` }, title: `第 ${day} 件`, finishedAt: `2026-11-0${day}T00:00:00.000Z` });
    const first = t.bridge.journal({ botId: t.botId, limit: 2 });
    expect(first.map((entry) => entry.title)).toEqual(["第 3 件", "第 2 件"]);
    expect(t.bridge.journal({ botId: t.botId, before: first[1].id }).map((entry) => entry.title)).toEqual(["第 1 件"]);

    const saved = t.bridge.saveSkill({ botId: t.botId, name: "deploy-check", text: "---\ndescription: 发布前检查\n---\n# 步骤" });
    expect(saved).not.toHaveProperty("path");
    expect(t.bridge.skills({ botId: t.botId })).toEqual([{ name: "deploy-check", description: "发布前检查", updatedAt: expect.any(String) }]);
    expect(t.bridge.skill({ botId: t.botId, name: "deploy-check" }).text).toContain("name: deploy-check");
    t.bridge.deleteSkill({ botId: t.botId, name: "deploy-check" });
    expect(t.bridge.skills({ botId: t.botId })).toEqual([]);
  });

  it("is listed in the phone protocol, reads as reads, and says so on a Mac without it", () => {
    for (const command of ["soul", "soul-save", "memory", "memory-save", "memory-move", "memory-delete", "memory-history", "memory-history-undo", "journal", "skills", "skill", "skill-save", "skill-delete"]) {
      expect(mobileCommands.has(`mobile:bot-${command}`), command).toBe(true);
    }
    for (const command of ["soul", "memory", "memory-history", "journal", "skills", "skill"]) expect(mobileReadCommands.has(`mobile:bot-${command}`), command).toBe(true);
    expect(mobileReadCommands.has("mobile:bot-soul-save")).toBe(false);
    const t = setup(false);
    expect(() => t.bridge.soul({ botId: t.botId })).toThrow(/不支持/u);
  });
});
