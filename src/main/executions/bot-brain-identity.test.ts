import { describe, expect, it } from "vitest";
import { chatPrompt, describeContext, directPrompt, memoryLines } from "./BotBrain";

const memory = {
  notes: [{ id: "m-1", text: "回答先给结论" }, { id: "m-2", text: "tag 用 v 开头", topic: "发布" }],
  omitted: 0,
  soul: "# 小狐\n\n负责发布前的检查。\n\n## 绝不\n\n- 自己推 tag",
  skills: [{ name: "release-readiness", description: "列出阻塞发布的东西" }],
  journal: ["11-20 · 修好登录页 · 完成 · acme/web#42"],
};

describe("the Bot's identity in its brain calls", () => {
  it("carries the soul, skills, journal and notebook by topic", () => {
    const lines = memoryLines(memory, false, "负责发布").join("\n");
    expect(lines).toContain("你的灵魂（用户写的");
    expect(lines).toContain("## 绝不\n\n- 自己推 tag");
    expect(lines).toContain("- release-readiness：列出阻塞发布的东西");
    expect(lines).toContain("- 11-20 · 修好登录页 · 完成 · acme/web#42");
    expect(lines).toContain("- [m-1] 回答先给结论\n主题“发布”：\n- [m-2] tag 用 v 开头");
  });

  it("does not repeat a soul that only says the responsibility", () => {
    expect(memoryLines({ ...memory, soul: "负责发布" }, false, "负责发布").join("\n")).not.toContain("你的灵魂");
    expect(memoryLines({ notes: [], omitted: 0 }, false).join("\n")).toContain("（还是空的）");
  });

  it("reaches chat, direct and task prompts", () => {
    expect(chatPrompt({ botName: "小狐", responsibility: "负责发布", recent: [], memory })).toContain("你的灵魂");
    expect(directPrompt({ botName: "小狐", responsibility: "负责发布", recent: [], workspace: "", memory })).toContain("你的技能");
    expect(describeContext({ botName: "小狐", responsibility: "负责发布", goal: "g", target: "t", acceptance: [], history: [], memory })).toContain("你最近完成的工作");
  });
});
