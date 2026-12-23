import { describe, expect, it } from "vitest";
import { CoreDatabase } from "../core/database";
import { BotRepository } from "./BotRepository";
import { BotMemoryStore, READD_GUARD_MS, lineCoverage, lineSimilarity } from "./BotMemory";

function setup() {
  let at = Date.parse("2026-11-01T00:00:00.000Z");
  const clock = { advance: (ms: number) => { at += ms; } };
  // One clock for messages and memory, as in the app.
  const now = () => new Date((at += 1_000));
  const core = new CoreDatabase(":memory:");
  const repository = new BotRepository(core, now);
  const { bot, conversation } = repository.createBot({ name: "助手", avatar: "fox", avatarKind: "animal", responsibility: "", environment: "本机" });
  const memory = new BotMemoryStore(core, now);
  const say = (text: string) => repository.appendMessage({ conversationId: conversation.id, sender: "me", text });
  const write = (text: string) => memory.apply(bot.id, conversation.id, [{ op: "add", id: "", text }]);
  return { memory, botId: bot.id, conversationId: conversation.id, say, write, clock };
}

describe("memory re-add guard", () => {
  it("does not write again a line the user undid, or nearly the same words", () => {
    const t = setup();
    t.say("以后回复短一点");
    const first = t.write("用户偏好：回复尽量简短，先给结论");
    t.memory.undo(first.changes);
    t.say("帮我看看 CI");
    const again = t.write("用户偏好：回复尽量简短，先给结论");
    expect(again.changes).toEqual([]);
    expect(again.refused).toEqual(["用户撤销或删掉过“用户偏好：回复尽量简短，先给结论”，没有再记"]);
    expect(t.write("用户偏好：回复要尽量简短，先给出结论").changes).toEqual([]);
    // Something else is written as before.
    expect(t.write("项目用 npm").changes.map((change) => change.op)).toEqual(["add"]);
    expect(t.memory.list(t.botId).map((entry) => entry.text)).toEqual(["项目用 npm"]);
  });

  it("writes it again when the user's own last message asks for it, or once two weeks have passed", () => {
    const t = setup();
    const first = t.write("用户偏好：回复尽量简短");
    t.memory.undoHistory(t.botId, t.memory.history(t.botId)[0].id);
    expect(first.changes).toHaveLength(1);
    t.say("还是记住吧：回复尽量简短");
    expect(t.write("用户偏好：回复尽量简短").changes.map((change) => change.op)).toEqual(["add"]);

    const other = setup();
    other.memory.undo(other.write("周报发给 alice").changes);
    other.clock.advance(READD_GUARD_MS + 1);
    expect(other.write("周报发给 alice").changes.map((change) => change.op)).toEqual(["add"]);
  });

  it("does not take a message from before the removal as asking for the line again", () => {
    const t = setup();
    t.say("记住：用 npm");
    const added = t.write("项目用 npm");
    expect(added.changes).toHaveLength(1);
    // Deleted while a reply to that same message is still running: it may not bring the line back.
    t.memory.delete(t.botId, added.changes[0].entry.id);
    expect(t.write("项目用 npm").refused).toEqual(["用户撤销或删掉过“项目用 npm”，没有再记"]);
    // Asked again after deleting it: written.
    t.say("还是记住：项目用 npm");
    expect(t.write("项目用 npm").changes.map((change) => change.op)).toEqual(["add"]);
  });

  it("keeps out what the user deleted and what a tidy-up archived, and an undone rewrite", () => {
    const t = setup();
    const deleted = t.memory.save(t.botId, { text: "部署用 Jenkins" });
    t.memory.delete(t.botId, deleted.id);
    expect(t.write("部署用 Jenkins").refused).toHaveLength(1);

    const archived = t.write("CI 偶尔超时").changes[0].entry;
    t.memory.moveAll(t.botId, [{ id: archived.id, topic: "archive", expected: archived.updatedAt }], "tidy-up");
    expect(t.write("CI 偶尔超时").refused).toHaveLength(1);

    const line = t.write("测试用 vitest").changes[0].entry;
    t.memory.apply(t.botId, t.conversationId, [{ op: "update", id: line.id, text: "测试用 jest" }]);
    t.memory.undoHistory(t.botId, t.memory.history(t.botId)[0].id);
    expect(t.memory.apply(t.botId, t.conversationId, [{ op: "update", id: line.id, text: "测试用 jest" }]).refused).toEqual(["用户撤销或删掉过“测试用 jest”，没有再记"]);
    expect(t.memory.get(t.botId, line.id)?.text).toBe("测试用 vitest");
  });

  it("measures how alike two lines are in Chinese and English", () => {
    expect(lineSimilarity("回复尽量简短", "回复尽量简短。")).toBe(1);
    expect(lineSimilarity("Never deploy without approval", "never deploy without an approval")).toBeGreaterThan(0.8);
    expect(lineSimilarity("项目用 npm", "CI 在 GitHub Actions")).toBeLessThan(0.2);
    expect(lineCoverage("回复尽量简短", "记住：回复尽量简短")).toBe(1);
    expect(lineCoverage("回复尽量简短", "帮我看看 CI")).toBe(0);
  });
});
