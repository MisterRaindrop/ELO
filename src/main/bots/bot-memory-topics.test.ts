import { describe, expect, it } from "vitest";
import { BOT_MEMORY_ARCHIVE_TOPIC } from "../../shared/bot-core-contracts";
import { CoreDatabase } from "../core/database";
import { BOT_MEMORY_ARCHIVE_MAX, BotMemoryStore, memoryTopic } from "./BotMemory";

function store() {
  let at = Date.parse("2026-11-01T00:00:00.000Z");
  return new BotMemoryStore(new CoreDatabase(":memory:"), () => new Date((at += 1_000)));
}

describe("memory by topic", () => {
  it("groups entries by topic, notebook first and archive last, and carries topics after the notebook", () => {
    const memory = store();
    const notebook = memory.save("b1", { text: "回答先给结论" });
    const release = memory.save("b1", { text: "发布前先跑 npm test", topic: "发布流程" });
    memory.save("b1", { text: "tag 用 v 开头", topic: "发布流程" });
    const old = memory.save("b1", { text: "旧的 CI 在 Jenkins 上" });
    memory.move("b1", old.id, "archive");
    const view = memory.topics("b1");
    expect(view.topics).toEqual([{ name: "", count: 1 }, { name: "发布流程", count: 2 }, { name: "archive", count: 1 }]);
    expect(view.entries.find((entry) => entry.id === release.id)?.topic).toBe("发布流程");
    expect(view.entries.find((entry) => entry.id === notebook.id)?.topic).toBeUndefined();

    const notes = memory.notes("b1");
    // The notebook comes first, topics after it; the archive never.
    expect(notes.notes.map((note) => [note.text, note.topic])).toEqual([
      ["回答先给结论", undefined], ["tag 用 v 开头", "发布流程"], ["发布前先跑 npm test", "发布流程"],
    ]);
    expect(notes.omitted).toBe(0);
    // Topic entries have their own budget, after the notebook's.
    expect(memory.notes("b1", 4_000, 10).notes.map((note) => note.text)).toEqual(["回答先给结论", "tag 用 v 开头"]);
  });

  it("names topics in one line, keeps the archive's name and refuses slashes", () => {
    expect(memoryTopic(undefined)).toBe("");
    expect(memoryTopic("  发布   流程 ")).toBe("发布 流程");
    expect(memoryTopic("Archive")).toBe(BOT_MEMORY_ARCHIVE_TOPIC);
    expect(() => memoryTopic("a/b")).toThrow(/斜杠/u);
    expect(() => memoryTopic("长".repeat(41))).toThrow(/40/u);
  });

  it("records every change in its history, newest first, by who made it", () => {
    const memory = store();
    const entry = memory.save("b1", { text: "周报发给 alice" });
    memory.save("b1", { id: entry.id, text: "周报发给 bob" });
    memory.apply("b1", "c1", [{ op: "add", id: "", text: "项目用 npm" }]);
    memory.move("b1", entry.id, "周报");
    memory.delete("b1", entry.id);
    const history = memory.history("b1");
    expect(history.map((row) => [row.author, row.changes.map((change) => change.op).join(","), row.conversationId])).toEqual([
      ["user", "remove", undefined], ["user", "move", undefined], ["bot", "add", "c1"], ["user", "update", undefined], ["user", "add", undefined],
    ]);
    expect(history[1].changes[0]).toMatchObject({ op: "move", fromTopic: "", entry: { topic: "周报" } });
    // A history of its own per Bot.
    expect(memory.history("b2")).toEqual([]);
  });

  it("undoes one history row, leaving lines changed since, and marks it undone", () => {
    const memory = store();
    const entry = memory.save("b1", { text: "周报发给 alice" });
    memory.move("b1", entry.id, "周报");
    const move = memory.history("b1")[0];
    expect(memory.undoHistory("b1", move.id)).toEqual({ kept: 0 });
    expect(memory.list("b1")[0].topic).toBeUndefined();
    expect(memory.history("b1")[1]).toMatchObject({ id: move.id, undoneAt: expect.any(String) });
    expect(memory.history("b1")[0].author).toBe("undo");
    expect(() => memory.undoHistory("b1", move.id)).toThrow(/撤销过/u);

    const deleted = memory.save("b1", { text: "会被删掉" });
    memory.delete("b1", deleted.id);
    memory.undoHistory("b1", memory.history("b1")[0].id);
    expect(memory.list("b1").map((item) => item.text)).toContain("会被删掉");

    const rewritten = memory.save("b1", { text: "第一版" });
    memory.save("b1", { id: rewritten.id, text: "第二版" });
    const rewrite = memory.history("b1")[0];
    memory.save("b1", { id: rewritten.id, text: "用户又改了" });
    expect(memory.undoHistory("b1", rewrite.id)).toEqual({ kept: 1 });
    expect(memory.list("b1").map((item) => item.text)).toContain("用户又改了");
  });

  it("undoes several changes to one entry in one reply back to where it started", () => {
    const memory = store();
    const entry = memory.apply("b1", "c1", [{ op: "add", id: "", text: "original" }]).changes[0].entry;
    // Rewritten, then taken out, by the same reply.
    const reply = memory.apply("b1", "c2", [{ op: "update", id: entry.id, text: "replacement" }, { op: "remove", id: entry.id, text: "" }]);
    expect(reply.changes.map((change) => change.op)).toEqual(["update", "remove"]);
    expect(memory.undo(reply.changes)).toEqual({ kept: 0 });
    expect(memory.get("b1", entry.id)?.text).toBe("original");

    // A chain of rewrites and a move goes back to the first words and topic, from the history too.
    const line = memory.save("b1", { text: "A" });
    memory.apply("b1", "c3", [{ op: "update", id: line.id, text: "B" }, { op: "update", id: line.id, text: "C" }]);
    expect(memory.undoHistory("b1", memory.history("b1")[0].id)).toEqual({ kept: 0 });
    expect(memory.get("b1", line.id)?.text).toBe("A");
    const moved = memory.moveAll("b1", [{ id: line.id, topic: "发布", expected: memory.get("b1", line.id)!.updatedAt }], "tidy-up");
    memory.save("b1", { id: line.id, text: "A2" });
    // The move's row alone: the rewrite since keeps the entry where it is.
    expect(memory.undoHistory("b1", moved.historyId!)).toEqual({ kept: 1 });
    expect(memory.get("b1", line.id)).toMatchObject({ text: "A2", topic: "发布" });

    // Added and removed by one reply: undoing leaves nothing behind.
    const both = memory.apply("b1", "c4", [{ op: "add", id: "", text: "一闪而过" }]);
    const gone = memory.apply("b1", "c4", [{ op: "remove", id: both.changes[0].entry.id, text: "" }]);
    expect(memory.undo([...both.changes, ...gone.changes])).toEqual({ kept: 0 });
    expect(memory.list("b1").some((item) => item.text === "一闪而过")).toBe(false);
  });

  it("moves many entries as one change only while each is as expected, and keeps the archive bounded", () => {
    const memory = store();
    const a = memory.save("b1", { text: "甲" });
    const b = memory.save("b1", { text: "乙" });
    memory.save("b1", { id: b.id, text: "乙（改过）" });
    const result = memory.moveAll("b1", [{ id: a.id, topic: "archive", expected: a.updatedAt }, { id: b.id, topic: "archive", expected: b.updatedAt }], "tidy-up");
    expect(result).toMatchObject({ moved: 1, skipped: [b.id], historyId: expect.any(String) });
    expect(memory.history("b1")[0]).toMatchObject({ author: "tidy-up", changes: [{ op: "move", entry: { id: a.id, topic: "archive" } }] });

    for (let index = 0; index < BOT_MEMORY_ARCHIVE_MAX + 2; index += 1) memory.save("b1", { text: `归档 ${index}`, topic: "archive" });
    expect(memory.topics("b1").topics.find((topic) => topic.name === "archive")!.count).toBe(BOT_MEMORY_ARCHIVE_MAX + 3);
    const one = memory.save("b1", { text: "再归档一条" });
    memory.move("b1", one.id, "archive");
    expect(memory.topics("b1").topics.find((topic) => topic.name === "archive")!.count).toBe(BOT_MEMORY_ARCHIVE_MAX);
  });

  it("carries the soul, skills and journal the identity source gives", () => {
    const memory = store();
    memory.useIdentity((botId) => botId === "b1" ? { soul: "  # 小狐\n\n负责发布  ", skills: [{ name: "bug-reproduction", description: "先复现" }], journal: ["11-20 · 修好登录"] } : {});
    expect(memory.notes("b1")).toMatchObject({ soul: "# 小狐\n\n负责发布", skills: [{ name: "bug-reproduction" }], journal: ["11-20 · 修好登录"] });
    expect(memory.notes("b2")).toEqual({ notes: [], omitted: 0 });
  });
});
