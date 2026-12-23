import { describe, expect, it, vi } from "vitest";
import { CoreDatabase } from "../core/database";
import type { StructuredCall } from "../executions/BotBrain";
import { BotMemoryStore } from "./BotMemory";
import { BotTidyUpService, checkTidyUpOps, isProtectedLine, tidyUpPrompt, tidyUpSnapshot } from "./bot-memory-tidy-up";

function setup(reply: (call: StructuredCall) => unknown = () => ({ ops: [] })) {
  let at = Date.parse("2026-11-01T00:00:00.000Z");
  const now = () => new Date((at += 1_000));
  const core = new CoreDatabase(":memory:");
  const memory = new BotMemoryStore(core, now);
  const structured = vi.fn(async (call: StructuredCall) => reply(call));
  const tidy = new BotTidyUpService({
    core, memory, now, brain: { structured: structured as never }, botName: (id) => id === "b1" ? "小狐" : undefined,
    soul: () => "# 小狐\n\n管发布", thinking: () => ({ provider: "claude", model: "sonnet" }),
  });
  const add = (text: string) => memory.apply("b1", "c1", [{ op: "add", id: "", text }]).changes.at(-1)!.entry;
  return { core, memory, tidy, structured, add };
}

describe("memory tidy-up", () => {
  it("uses English operation instructions and protects user content in English mode", () => {
    const t = setup();
    t.memory.save("b1", { text: "Use npm for this project" });
    const snapshot = tidyUpSnapshot(t.memory.list("b1"));
    const input = { botName: "Reviewer", snapshot, topics: ["Releases"], soul: "# Reviewer" };
    const english = tidyUpPrompt({ ...input, language: "en" });
    expect(english).toContain("Use English for new topic names");
    expect(english).toContain("Use npm for this project  [KEEP:");
    expect(english).not.toMatch(/\p{Script=Han}/u);
    expect(tidyUpPrompt({ ...input, language: "zh-CN" })).toContain("【保留：");
    t.core.close();
  });
  it("numbers the notebook's lines, marks the user's, and never shows topics or the archive", () => {
    const t = setup();
    const a = t.add("项目用 npm");
    t.memory.save("b1", { text: "周报发给 alice" });
    t.add("以后都用中文回复");
    const topical = t.add("tag 用 v 开头");
    t.memory.move("b1", topical.id, "发布");
    const snapshot = tidyUpSnapshot(t.memory.list("b1"));
    expect(snapshot.map((line) => line.entry.text)).toEqual(["项目用 npm", "周报发给 alice", "以后都用中文回复"]);
    expect(snapshot[0].ref).toMatch(/^L1#[0-9a-f]{4}$/u);
    expect(snapshot[0].entry.id).toBe(a.id);
    expect(snapshot.map((line) => isProtectedLine(line.entry))).toEqual([false, true, true]);
    const prompt = tidyUpPrompt({ botName: "小狐", snapshot, topics: ["发布"] });
    expect(prompt).toContain(`${snapshot[1].ref} 周报发给 alice  【保留`);
    expect(prompt).toContain("已有主题：发布");
    expect(prompt).not.toContain("tag 用 v 开头");
  });

  it("keeps ops that move or merge lines and skips the rest, each with why", () => {
    const t = setup();
    for (const text of ["项目用 npm", "项目使用 npm 管理依赖", "PR #12 第二轮审查", "CI 在 GitHub Actions", "发布要先跑 e2e", "部署脚本在 scripts/deploy"]) t.add(text);
    t.memory.save("b1", { text: "用户写的" });
    for (let index = 0; index < 6; index += 1) t.add(`填充 ${index}`);
    const snapshot = tidyUpSnapshot(t.memory.list("b1"));
    const ref = (index: number) => snapshot[index].ref;
    const { ops, skipped } = checkTidyUpOps(snapshot, { ops: [
      { op: "merge", lines: [ref(0), ref(1)], keep: ref(0), reason: "", topic: "" },
      { op: "retire", lines: [ref(2)], keep: "", reason: "done", topic: "" },
      { op: "demote", lines: [ref(4), ref(5)], keep: "", reason: "", topic: "发布流程" },
      { op: "retire", lines: [ref(0)], keep: "", reason: "stale", topic: "" },
      { op: "retire", lines: [ref(6)], keep: "", reason: "stale", topic: "" },
      { op: "demote", lines: [ref(3)], keep: "", reason: "", topic: "archive" },
      { op: "merge", lines: [ref(3)], keep: "L99#0000", reason: "", topic: "" },
      { op: "rewrite", lines: [ref(3)], keep: "", reason: "", topic: "" },
      { op: "retire", lines: ["L42#beef"], keep: "", reason: "stale", topic: "" },
    ] });
    expect(ops).toEqual([
      { op: "merge", entryIds: [snapshot[0].entry.id, snapshot[1].entry.id], keepId: snapshot[0].entry.id },
      { op: "retire", entryId: snapshot[2].entry.id, reason: "done" },
      { op: "demote", entryIds: [snapshot[4].entry.id, snapshot[5].entry.id], topic: "发布流程" },
    ]);
    expect(skipped).toEqual([
      "第 4 个归档：有一行已经被前面的操作用掉了",
      "第 5 个归档：动到了用户写的或用户定下的规矩，只有用户能改",
      "第 6 个移到主题：主题名不能用",
      "第 7 个合并：保留的那一行不在要合并的行里",
      "第 8 个操作：不是 Moshi 认识的操作",
      "第 9 个归档：提到的行已经不在记事本里了",
    ]);
  });

  it("lets no more than a quarter of the lines leave by merge or retire", () => {
    const t = setup();
    for (let index = 0; index < 8; index += 1) t.add(`第 ${index} 条`);
    const snapshot = tidyUpSnapshot(t.memory.list("b1"));
    const retire = (index: number) => ({ op: "retire", lines: [snapshot[index].ref], keep: "", reason: "stale", topic: "" });
    const { ops, skipped } = checkTidyUpOps(snapshot, { ops: [retire(0), retire(1), retire(2)] });
    expect(ops).toHaveLength(2);
    expect(skipped).toEqual(["第 3 个归档：一次整理拿走的行太多了"]);
  });

  it("drafts with the Bot's brain, then applies the kept ops as one undoable change", async () => {
    const t = setup((call) => {
      const refs = [...call.prompt.matchAll(/^(L\d+#[0-9a-f]{4}) /gmu)].map((match) => match[1]);
      return { ops: [
        { op: "merge", lines: [refs[0], refs[1]], keep: refs[1], reason: "", topic: "" },
        { op: "demote", lines: [refs[2]], keep: "", reason: "", topic: "发布" },
      ] };
    });
    t.add("项目用 npm");
    t.add("项目用 npm 装依赖");
    t.add("发布前跑 e2e");
    const draft = await t.tidy.draft("b1");
    expect(t.structured).toHaveBeenCalledWith(expect.objectContaining({ provider: "claude", model: "sonnet", prompt: expect.stringContaining("管发布") }));
    expect(draft).toMatchObject({ state: "draft", skipped: [], ops: [{ op: "merge" }, { op: "demote", topic: "发布" }] });
    expect(draft.lines.map((line) => line.text)).toEqual(["项目用 npm", "项目用 npm 装依赖", "发布前跑 e2e"]);
    expect(t.tidy.current("b1")?.id).toBe(draft.id);

    const applied = t.tidy.apply("b1", draft.id, [0]);
    expect(applied).toMatchObject({ moved: 1, draft: { state: "applied", historyId: expect.any(String) } });
    const topics = Object.fromEntries(t.memory.list("b1").map((entry) => [entry.text, entry.topic ?? ""]));
    expect(topics).toEqual({ "项目用 npm": "archive", "项目用 npm 装依赖": "", "发布前跑 e2e": "" });
    expect(t.tidy.current("b1")).toBeUndefined();
    expect(() => t.tidy.apply("b1", draft.id)).toThrow(/应用过/u);

    t.memory.undoHistory("b1", applied.draft.historyId!);
    expect(t.memory.list("b1").every((entry) => !entry.topic)).toBe(true);
  });

  it("leaves a line the user changed after the draft, and refuses when every line changed", async () => {
    const t = setup((call) => {
      const refs = [...call.prompt.matchAll(/^(L\d+#[0-9a-f]{4}) /gmu)].map((match) => match[1]);
      return { ops: [{ op: "retire", lines: [refs[0]], keep: "", reason: "stale", topic: "" }] };
    });
    const first = t.add("旧的 CI 在 Jenkins");
    t.add("别的");
    const draft = await t.tidy.draft("b1");
    t.memory.save("b1", { id: first.id, text: "CI 已经迁到 GitHub Actions" });
    expect(() => t.tidy.apply("b1", draft.id)).toThrow(/改过了/u);
    expect(t.memory.get("b1", first.id)?.topic).toBeUndefined();
    t.tidy.discard("b1", draft.id);
    expect(t.tidy.current("b1")).toBeUndefined();
  });

  it("does not archive a line an undo changed back after the draft, even one its preview showed in other words", async () => {
    // The draft retires the line as it read then; the undo puts back the user's rule in its place.
    const t = setup((call) => {
      const ref = [...call.prompt.matchAll(/^(L\d+#[0-9a-f]{4}) (.*)$/gmu)].find((match) => match[2] === "Deployment is finished")![1];
      return { ops: [{ op: "retire", lines: [ref], keep: "", reason: "done", topic: "" }] };
    });
    const rule = t.add("Never deploy without approval");
    t.add("项目用 npm");
    t.add("CI 在 GitHub Actions");
    t.memory.apply("b1", "c1", [{ op: "update", id: rule.id, text: "Deployment is finished" }]);
    const edit = t.memory.history("b1")[0];
    const draft = await t.tidy.draft("b1");
    expect(draft.ops).toEqual([{ op: "retire", entryId: rule.id, reason: "done" }]);
    expect(draft.lines).toEqual([expect.objectContaining({ id: rule.id, text: "Deployment is finished" })]);

    const before = t.memory.get("b1", rule.id)!.updatedAt;
    t.memory.undoHistory("b1", edit.id);
    const restored = t.memory.get("b1", rule.id)!;
    expect(restored.text).toBe("Never deploy without approval");
    // The undo is a new revision of the line.
    expect(restored.updatedAt > before).toBe(true);

    expect(() => t.tidy.apply("b1", draft.id)).toThrow(/改过了/u);
    expect(t.memory.get("b1", rule.id)).toMatchObject({ text: "Never deploy without approval" });
    expect(t.memory.get("b1", rule.id)?.topic).toBeUndefined();
  });

  it("checks each line's words and protection when applying, not only its revision", async () => {
    const t = setup((call) => {
      const ref = [...call.prompt.matchAll(/^(L\d+#[0-9a-f]{4}) (.*)$/gmu)].find((match) => match[2] === "Deployment is finished")![1];
      return { ops: [{ op: "retire", lines: [ref], keep: "", reason: "done", topic: "" }] };
    });
    const line = t.add("Deployment is finished");
    t.add("项目用 npm");
    const draft = await t.tidy.draft("b1");
    // A database written before undo advanced the revision: the words changed, the timestamp did not.
    t.core.db.prepare("UPDATE bot_memories SET text = 'Never deploy without approval' WHERE id = ?").run(line.id);
    expect(() => t.tidy.apply("b1", draft.id)).toThrow(/改过了/u);
    expect(t.memory.get("b1", line.id)?.topic).toBeUndefined();
  });

  it("says why it cannot draft: no Bot, no brain, or too little to tidy", async () => {
    const t = setup();
    await expect(t.tidy.draft("nobody")).rejects.toThrow(/不存在/u);
    t.add("只有一条");
    await expect(t.tidy.draft("b1")).rejects.toThrow(/不到两条/u);
    const noBrain = new BotTidyUpService({ core: t.core, memory: t.memory, botName: () => "小狐" });
    await expect(noBrain.draft("b1")).rejects.toThrow(/没有可用的 Bot 大脑/u);
  });
});
