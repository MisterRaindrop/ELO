import { describe, expect, it } from "vitest";
import { proposalSoul, soulDescription, starterSoul } from "../../shared/bot-soul";
import { CoreDatabase } from "../core/database";
import { BotRepository } from "./BotRepository";
import { BotSoulStore } from "./bot-soul-store";

describe("BotSoulStore", () => {
  it("keeps the soul separate from the role, including before the first save", () => {
    const core = new CoreDatabase(":memory:");
    const bots = new BotRepository(core);
    const { bot } = bots.createBot({ name: "发布检查", avatar: "fox", avatarKind: "animal", responsibility: "负责发布前检查", environment: "本机" });
    const souls = new BotSoulStore(core);
    expect(souls.get(bot.id)).toMatchObject({ text: "" });
    const saved = souls.save(bot.id, "# 发布检查\n\n只在发布前出现。\n\n## 绝不\n\n- 自己推 tag");
    expect(saved).toMatchObject({ description: "只在发布前出现。", updatedAt: expect.any(String) });
    expect(souls.text(bot.id)).toContain("## 绝不");
    expect(() => souls.save(bot.id, "服务器密码：Abc@12345")).toThrow(/秘密/u);
    expect(() => souls.save(bot.id, "x".repeat(20_001))).toThrow(/20000/u);
    souls.setTemplate(bot.id, "pr-review");
    expect(souls.get(bot.id)).toMatchObject({ templateId: "pr-review", text: saved.text });
  });

  it("describes a soul by its first paragraph, never a heading, a list or the starter line", () => {
    expect(soulDescription("# 名字\n\n- 列表\n\n审核 PR，\n只报告能复现的问题。\n\n## 怎么做")).toBe("审核 PR， 只报告能复现的问题。");
    expect(soulDescription(starterSoul("小狐"))).toBeUndefined();
    expect(soulDescription("")).toBeUndefined();
  });

  it("drafts a new Bot's soul from what it is for, starting read-only", () => {
    const soul = proposalSoul("代码审查", { purpose: "审核请你审的 PR", watches: "等你审核的 PR", does: "列出有风险的改动", reports: "在这里", template: "代码审查" });
    expect(soul).toMatch(/^# 代码审查\n\n## 我怎么做事\n\n- 关注：等你审核的 PR\n- 做什么：列出有风险的改动\n- 汇报：在这里\n- 从模板“代码审查”开始。\n\n## 绝不/u);
    expect(soulDescription(soul)).toBeUndefined();
  });
});
