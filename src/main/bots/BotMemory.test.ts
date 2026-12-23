import { describe, expect, it } from "vitest";
import { CoreDatabase } from "../core/database";
import { BOT_MEMORY_MAX_ENTRIES, BotMemoryStore, holdsSecret } from "./BotMemory";

/** A clock that moves one second per reading, so entries have distinct times. */
function store() {
  let at = Date.parse("2026-10-31T00:00:00.000Z");
  return new BotMemoryStore(new CoreDatabase(":memory:"), () => new Date((at += 1_000)));
}

describe("BotMemoryStore", () => {
  it("adds what the Bot asks for, skipping repeats and secrets, and rewrites or removes entries by id", () => {
    const memory = store();
    const first = memory.apply("b1", "c1", [
      { op: "add", id: "", text: "  用户喜欢  简短的回复 " },
      { op: "add", id: "", text: "用户喜欢简短的回复" },
      { op: "add", id: "", text: "数据库密码 password=hunter2abc" },
      { op: "add", id: "", text: "项目用 pnpm" },
    ]);
    expect(first.changes.map((change) => [change.op, change.entry.text])).toEqual([["add", "用户喜欢 简短的回复"], ["add", "项目用 pnpm"]]);
    expect(first.refused).toEqual(["含有密码、token 或密钥的内容不会记下"]);
    expect(memory.list("b1").map((entry) => [entry.text, entry.source, entry.conversationId])).toEqual([["项目用 pnpm", "bot", "c1"], ["用户喜欢 简短的回复", "bot", "c1"]]);
    // Another Bot's notebook is its own.
    expect(memory.list("b2")).toEqual([]);

    const pnpm = memory.list("b1")[0];
    const second = memory.apply("b1", "c2", [
      { op: "update", id: pnpm.id, text: "项目用 npm，不用 pnpm" },
      { op: "update", id: "m-nothere", text: "x" },
      { op: "remove", id: memory.list("b1")[1].id, text: "" },
    ]);
    expect(second.changes.map((change) => change.op)).toEqual(["update", "remove"]);
    expect(second.changes[0]).toMatchObject({ previous: "项目用 pnpm" });
    expect(second.refused).toEqual(["没有编号为 m-nothere 的记忆，没有改"]);
    expect(memory.list("b1").map((entry) => entry.text)).toEqual(["项目用 npm，不用 pnpm"]);
  });

  it("undoes one reply's changes, but leaves an entry the user changed since", () => {
    const memory = store();
    const kept = memory.apply("b1", "c1", [{ op: "add", id: "", text: "早先记下的" }]).changes[0].entry;
    const reply = memory.apply("b1", "c1", [
      { op: "add", id: "", text: "新记的" },
      { op: "update", id: kept.id, text: "早先记下的（改过）" },
    ]);
    memory.undo(reply.changes);
    expect(memory.list("b1").map((entry) => entry.text)).toEqual(["早先记下的"]);

    const removal = memory.apply("b1", "c1", [{ op: "remove", id: kept.id, text: "" }]);
    expect(memory.list("b1")).toEqual([]);
    memory.undo(removal.changes);
    expect(memory.list("b1").map((entry) => entry.id)).toEqual([kept.id]);

    const added = memory.apply("b1", "c1", [{ op: "add", id: "", text: "Bot 记的" }]);
    memory.save("b1", { id: added.changes[0].entry.id, text: "用户改成这样" });
    expect(memory.undo(added.changes)).toEqual({ kept: 1 });
    expect(memory.list("b1").map((entry) => entry.text)).toContain("用户改成这样");
    expect(memory.undo(memory.apply("b1", "c1", [{ op: "add", id: "", text: "再记一条" }]).changes)).toEqual({ kept: 0 });
  });

  it("lets the user add, rewrite, delete and clear in settings, refusing empty text and secrets", () => {
    const memory = store();
    const entry = memory.save("b1", { text: "周报发给 alice" });
    expect(entry.source).toBe("user");
    expect(memory.save("b1", { id: entry.id, text: "周报发给 bob" }).text).toBe("周报发给 bob");
    expect(() => memory.save("b1", { text: "   " })).toThrow(/不能为空/u);
    expect(() => memory.save("b1", { text: `token: ghp_${"test".repeat(8)}1` })).toThrow(/秘密/u);
    expect(() => memory.save("b1", { id: "m-gone", text: "x" })).toThrow(/不在了/u);
    expect(memory.save("b1", { text: "x".repeat(800) }).text).toHaveLength(500);
    memory.delete("b1", entry.id);
    expect(memory.list("b1")).toHaveLength(1);
    expect(memory.clear("b1")).toBe(1);
    expect(memory.list("b1")).toEqual([]);
  });

  it("carries the most recently changed entries within the budget and says how many were left out", () => {
    const memory = store();
    for (const text of ["一".repeat(300), "二".repeat(300), "三".repeat(300)]) memory.save("b1", { text });
    const notes = memory.notes("b1", 700);
    expect(notes.notes.map((note) => note.text[0])).toEqual(["三", "二"]);
    expect(notes.omitted).toBe(1);
    // Settings mark what the default budget leaves out.
    expect(memory.view("b1").omittedIds).toEqual([]);
    for (let index = 0; index < 12; index += 1) memory.save("b1", { text: `${index}`.padEnd(400, "。") });
    expect(memory.view("b1").omittedIds).toEqual(memory.list("b1").slice(10).map((entry) => entry.id));
  });

  it(`keeps at most ${BOT_MEMORY_MAX_ENTRIES} entries, making room from the Bot's oldest, never the user's`, () => {
    const memory = store();
    memory.save("b1", { text: "用户写的第一条" });
    memory.apply("b1", "c1", [{ op: "add", id: "", text: "Bot 记的最早一条" }]);
    for (let index = 2; index < BOT_MEMORY_MAX_ENTRIES; index += 1) memory.apply("b1", "c1", [{ op: "add", id: "", text: `Bot 第 ${index} 条` }]);
    expect(memory.list("b1")).toHaveLength(BOT_MEMORY_MAX_ENTRIES);

    const full = memory.apply("b1", "c2", [{ op: "add", id: "", text: "新的一条" }]);
    expect(full.changes.map((change) => [change.op, change.entry.text, "evicted" in change && change.evicted])).toEqual([
      ["remove", "Bot 记的最早一条", true], ["add", "新的一条", false],
    ]);
    const texts = memory.list("b1").map((entry) => entry.text);
    expect(texts).toHaveLength(BOT_MEMORY_MAX_ENTRIES);
    expect(texts).toContain("用户写的第一条");
    // Undo brings the dropped entry back.
    memory.undo(full.changes);
    expect(memory.list("b1").map((entry) => entry.text)).toContain("Bot 记的最早一条");
  });

  it("adds nothing to a notebook full of the user's own entries, and says so", () => {
    const memory = store();
    for (let index = 0; index < BOT_MEMORY_MAX_ENTRIES; index += 1) memory.save("b1", { text: `用户第 ${index} 条` });
    const result = memory.apply("b1", "c1", [{ op: "add", id: "", text: "Bot 想记的" }]);
    expect(result.changes).toEqual([]);
    expect(result.refused).toEqual([`记事本已满（${BOT_MEMORY_MAX_ENTRIES} 条，都是用户写的），没有记下新的`]);
    expect(() => memory.save("b1", { text: "再加一条" })).toThrow("记事本已满");
    expect(memory.list("b1")).toHaveLength(BOT_MEMORY_MAX_ENTRIES);
    expect(memory.list("b1").map((entry) => entry.text)).toContain("用户第 0 条");
  });

  it("refuses a credential named with its value in Chinese or English, but not the mere word", () => {
    for (const text of ["记住我的服务器密码：Abc@123", "my password is hunter2", `API key 是 sk-${"test".repeat(3)}2`, `GitHub token 为 ghp_${"test".repeat(3)}3`, "口令是 opensesame", "私钥：synthetic-key-body"]) {
      expect(holdsSecret(text), text).toBe(true);
    }
    for (const text of ["用户不想在代码里写 API key", "不要记密码", "token 用量要省着点", "登录用 SSH 密钥，不用密码"]) {
      expect(holdsSecret(text), text).toBe(false);
    }
  });

  it("refuses stale Bot update/remove requests when the user edited the entry meanwhile", () => {
    let clock = Date.parse("2026-10-20T01:00:00.000Z");
    const core = new CoreDatabase(":memory:");
    const memory = new BotMemoryStore(core, () => new Date((clock += 1_000)));
    const entry = memory.save("b1", { text: "初始偏好" });
    const snapshot = new Map([[entry.id, entry.updatedAt]]);

    // User edits the entry before the in-flight Bot reply lands.
    memory.save("b1", { id: entry.id, text: "用户最新修改" });
    const updated = memory.apply("b1", "c1", [{ op: "update", id: entry.id, text: "Bot 的旧覆盖" }], snapshot);
    expect(updated.changes).toEqual([]);
    expect(updated.refused).toHaveLength(1);
    expect(memory.get("b1", entry.id)?.text).toBe("用户最新修改");

    const removed = memory.apply("b1", "c1", [{ op: "remove", id: entry.id, text: "" }], snapshot);
    expect(removed.changes).toEqual([]);
    expect(removed.refused).toHaveLength(1);
    expect(memory.get("b1", entry.id)?.text).toBe("用户最新修改");
  });
});
