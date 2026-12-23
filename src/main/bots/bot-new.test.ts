import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { botAnimals } from "../../shared/bot-animals";
import type { BotDraftInput } from "../../shared/bot-contracts";
import { botCoreChannels, type BotIdentitySuggestion, type NewBotResult } from "../../shared/bot-core-contracts";
import { CoreDatabase } from "../core/database";
import type { StructuredCall } from "../executions/BotBrain";
import { BotScheduleStore } from "../schedules/BotScheduleStore";
import { BotMemoryStore } from "./BotMemory";
import { BotRepository } from "./BotRepository";
import { createBotCore } from "./bot-core";
import { createBotWithIdentity, draftIdentity, freeAnimal, freeBotName, identityPrompt, suggestIdentity } from "./bot-new";
import { botCoreHandlers } from "./register-bot-core-ipc";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup(reply?: (call: StructuredCall) => unknown) {
  const root = mkdtempSync(join(tmpdir(), "moshi-new-bot-"));
  roots.push(root);
  const core = new CoreDatabase(":memory:");
  const repository = new BotRepository(core);
  const memory = new BotMemoryStore(core);
  const structured = vi.fn(async (call: StructuredCall) => {
    if (!reply) throw new Error("no brain");
    return reply(call);
  });
  const botCore = createBotCore({ core, repository, memory, skillsRoot: root, ...(reply ? { brain: { structured: structured as never } } : {}) });
  const reveal = vi.fn();
  const handlers = botCoreHandlers(botCore, { reveal });
  const call = <T>(channel: string, input?: unknown) => handlers[channel](input) as T;
  return { core, repository, memory, botCore, handlers, call, structured, reveal };
}

const animal = (id: string) => ({ name: "x", avatar: id, avatarKind: "animal" as const });
const draft = (patch: Partial<BotDraftInput> = {}): BotDraftInput => ({ name: "代码审查", avatar: "owl", avatarKind: "animal", responsibility: "", environment: "本机", ...patch });

describe("new Bot flow", () => {
  it("names a Bot apart from the others and gives it an animal nobody wears", () => {
    expect(freeBotName([{ name: "代码审查" }, { name: "代码审查 2" }], "代码审查")).toBe("代码审查 3");
    expect(freeBotName([], "  ")).toBe("新 Bot");
    expect(freeBotName([{ name: "Ops" }], "ops")).toBe("ops 2");
    expect(freeAnimal([animal("owl")], "seed", "owl")).not.toBe("owl");
    expect(freeAnimal([animal("fox")], "seed", "owl")).toBe("owl");
    const allButOne = botAnimals.slice(1).map((entry) => animal(entry.id));
    expect(freeAnimal(allButOne, "anything")).toBe(botAnimals[0].id);
  });

  it("drafts a name and soul without the brain, from the template or the purpose", () => {
    const fromTemplate = draftIdentity({ purpose: "", templateId: "pr-review", bots: [{ name: "代码审查" }] });
    expect(fromTemplate).toMatchObject({ name: "代码审查 2", purpose: "审核请你审的 PR，列出有风险的改动。", by: "draft" });
    expect(fromTemplate.soul).toContain("- 从模板“代码审查”开始。");
    expect(draftIdentity({ purpose: "盯着 CI", bots: [] })).toMatchObject({ name: "新 Bot", purpose: "盯着 CI" });
    expect(draftIdentity({ purpose: "", templateId: "pr-review", language: "en", bots: [] }).name).toBe("Pull request review");
  });

  it("asks the brain for a name and soul, quoting the purpose as data, and falls back when it fails", async () => {
    const t = setup(() => ({ name: "审查官", purpose: "审 PR 只报能复现的问题", soul: "# 别的名字\n\n审 PR 只报能复现的问题。\n\n## 绝不\n\n- 自己评论" }));
    t.repository.createBot(draft({ name: "审查官" }));
    const suggestion = await t.call<Promise<BotIdentitySuggestion>>(botCoreChannels.suggestIdentity, { purpose: "帮我审 PR" });
    expect(suggestion).toEqual({ name: "审查官 2", purpose: "审 PR 只报能复现的问题", soul: "# 审查官 2\n\n审 PR 只报能复现的问题。\n\n## 绝不\n\n- 自己评论\n", by: "brain" });
    expect(t.structured.mock.calls[0][0].prompt).toContain("```\n帮我审 PR\n```");
    expect(t.structured.mock.calls[0][0].prompt).toContain("不要和这些已有的 Bot 重名：审查官");

    const failing = setup(() => { throw new Error("brain down"); });
    expect(await suggestIdentity({ brain: failing.botCore.brain, bots: () => [] }, { purpose: "盯 CI" })).toMatchObject({ by: "draft", purpose: "盯 CI" });
    await expect(suggestIdentity({ bots: () => [] }, { purpose: "服务器密码：Abc@12345" })).resolves.toMatchObject({ by: "draft" });
    await expect(suggestIdentity({ brain: failing.botCore.brain, bots: () => [] }, { purpose: "服务器密码：Abc@12345" })).rejects.toThrow(/秘密/u);
    expect(identityPrompt("x", [], "代码审查")).toContain("模板“代码审查”");
  });

  it.each([
    { language: "en", instruction: "Write the name, purpose, and soul in English.", heading: "## Never" },
    { language: "zh-CN", instruction: "和用户写用途的语言一致", heading: "## 绝不" },
  ] as const)("uses $language for the identity prompt and fallback", async ({ language, instruction, heading }) => {
    const t = setup(() => { throw new Error("brain unavailable"); });
    const suggest = botCoreHandlers(t.botCore, { language: () => language })[botCoreChannels.suggestIdentity];
    const result = await suggest({ purpose: "Review pull requests" }) as BotIdentitySuggestion;
    const { prompt } = t.structured.mock.calls[0][0];
    expect(prompt).toContain(instruction);
    expect(result.soul).toContain(heading);
    expect(result.by).toBe("draft");
    if (language === "en") expect(prompt + JSON.stringify(result)).not.toMatch(/\p{Script=Han}/u);
  });

  it("creates a Bot with its soul, template and skills, wearing a free animal", () => {
    const t = setup();
    t.repository.createBot(draft({ name: "已有的" }));
    const made = t.call<NewBotResult>(botCoreChannels.createBot, {
      draft: draft({ name: "代码审查 2", avatar: "owl" }),
      soul: "# 代码审查 2\n\n审核请你审的 PR。\n\n## 绝不\n\n- 自己评论",
      templateId: "pr-review",
    });
    expect(made.bot.avatar).not.toBe("owl");
    expect(made.bot.avatarKind).toBe("animal");
    expect(made.bot.responsibility).toBe("审核请你审的 PR，列出有风险的改动。");
    expect(t.botCore.souls.get(made.bot.id)).toMatchObject({ templateId: "pr-review", text: expect.stringContaining("## 绝不") });
    expect(t.botCore.skills.list(made.bot.id).map((skill) => skill.name)).toEqual(["pr-review-checklist"]);
    const note = t.repository.messages(made.conversation.id, { limit: 10 }).at(-1)!;
    expect(note.text).toContain("从模板“代码审查”创建，带着技能：pr-review-checklist。");

    const bare = t.call<NewBotResult>(botCoreChannels.createBot, { draft: draft({ name: "空白", avatar: "fox", responsibility: "随便聊" }), templateId: "pr-review", skills: [] });
    expect(t.botCore.skills.list(bare.bot.id)).toEqual([]);
    expect(t.botCore.souls.get(bare.bot.id).text).not.toContain("随便聊");
    expect(() => t.call(botCoreChannels.createBot, { draft: draft({ name: "坏的" }), soul: `token: ghp_${"test".repeat(8)}1` })).toThrow(/秘密/u);
    expect(t.repository.snapshot().bots.map((bot) => bot.name)).not.toContain("坏的");
  });

  it("creates a disabled schedule per conversation through the create-Bot channel", () => {
    const t = setup();
    const schedules = new BotScheduleStore(t.core, () => new Date("2026-11-23T02:00:00Z"));
    const create = botCoreHandlers(t.botCore, { schedules })[botCoreChannels.createBot];
    const made = create({ draft: draft({ name: "CI 分诊" }), templateId: "ci-failures" }) as NewBotResult;
    const other = create({ draft: draft({ name: "CI 分诊 2" }), templateId: "ci-failures" }) as NewBotResult;

    const pausedSchedule = {
      name: "每周 CI 失败汇总", prompt: expect.stringContaining("过去七天的 CI 失败"),
      kind: "daily", localTime: "09:00", weekdaysOnly: true, enabled: false,
    };
    expect(schedules.list()).toMatchObject([
      { ...pausedSchedule, conversationId: made.conversation.id },
      { ...pausedSchedule, conversationId: other.conversation.id },
    ]);
    expect(schedules.due()).toEqual([]);
    expect(t.botCore.skills.list(made.bot.id).map(({ name }) => name)).toEqual(["ci-failure-triage"]);
    expect(t.repository.messages(made.conversation.id).at(-1)).toMatchObject({
      sender: "system", text: expect.stringContaining("带着技能：ci-failure-triage。给它一个失败的 CI 链接或 PR。"),
    });
  });

  it("uses the configured gallery language and the local IANA time zone for template schedules", () => {
    const t = setup();
    const schedules = new BotScheduleStore(t.core, () => new Date("2026-11-23T02:00:00Z"));
    const resolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
    const localZone = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...resolvedOptions.call(this), timeZone: "America/New_York" };
    });
    try {
      const create = botCoreHandlers(t.botCore, { schedules, language: () => "en" })[botCoreChannels.createBot];
      const made = create({ draft: draft({ name: "CI triage" }), templateId: "ci-failures" }) as NewBotResult;
      expect(schedules.list(made.conversation.id)).toMatchObject([{
        name: "Weekly CI failure digest",
        prompt: expect.stringContaining("Summarize CI failures from the past seven days"),
        localTime: "09:00",
        timeZone: "America/New_York",
        nextRunAt: "2026-11-23T14:00:00.000Z",
        enabled: false,
      }]);
      expect(made.bot.responsibility).not.toMatch(/\p{Script=Han}/u);
      expect(t.botCore.souls.get(made.bot.id).text).toContain("## How I work");
      expect(t.repository.messages(made.conversation.id).map(({ text }) => text).join("\n")).not.toMatch(/\p{Script=Han}/u);
    } finally {
      localZone.mockRestore();
    }
  });

  it("preserves the existing schedule and first-chat message when creation is retried for the same conversation", () => {
    const t = setup();
    const schedules = new BotScheduleStore(t.core, () => new Date("2026-11-23T02:00:00Z"));
    const deps = { ...t.botCore, schedules };
    const createBot = t.repository.createBot.bind(t.repository);
    vi.spyOn(t.repository, "createBot").mockImplementation((input, _key, display) => createBot(input, "a".repeat(64), display));
    const input = { draft: draft({ name: "CI 分诊", avatar: "🦝", avatarKind: "emoji" }), templateId: "ci-failures" };

    const made = createBotWithIdentity(deps, input);
    const [original] = schedules.list(made.conversation.id);
    const edited = schedules.save({ ...original, enabled: true, prompt: "只检查主分支" });
    const messages = t.repository.messages(made.conversation.id);
    const soul = t.botCore.souls.get(made.bot.id);

    const retried = createBotWithIdentity({ ...deps, language: "en" }, input);
    expect(retried.conversation.id).toBe(made.conversation.id);
    expect(schedules.list(made.conversation.id)).toEqual([edited]);
    expect(t.repository.messages(made.conversation.id)).toEqual(messages);
    expect(t.botCore.souls.get(retried.bot.id)).toEqual(soul);
  });

  it("creates a Bot from a scheduled template without a schedule store", () => {
    const t = setup();
    const made = t.call<NewBotResult>(botCoreChannels.createBot, { draft: draft(), templateId: "standup" });
    expect(t.botCore.souls.get(made.bot.id).templateId).toBe("standup");
    expect(t.botCore.skills.list(made.bot.id).map(({ name }) => name)).toEqual(["status-brief"]);
    expect(t.repository.messages(made.conversation.id).at(-1)?.text).toContain("先问要覆盖哪些项目");
  });

  it("serves the soul, memory, journal, skills and templates over its channels", async () => {
    const t = setup();
    const { bot } = t.repository.createBot(draft({ name: "发布", responsibility: "管发布" }));
    expect(t.call(botCoreChannels.soulGet, { botId: bot.id })).toMatchObject({ text: "" });
    expect(t.call(botCoreChannels.soulSave, { botId: bot.id, text: "# 发布\n\n只管发布前检查。" })).toMatchObject({ description: "只管发布前检查。" });
    // The one-line role is independent of the soul.
    expect(t.repository.getBot(bot.id)?.responsibility).toBe("管发布");
    expect(() => t.call(botCoreChannels.soulGet, { botId: "bot-nobody" })).toThrow(/不存在/u);

    const entry = t.call<{ id: string }>(botCoreChannels.memorySave, { botId: bot.id, text: "tag 用 v 开头", topic: "发布" });
    t.call(botCoreChannels.memoryMove, { botId: bot.id, id: entry.id, topic: "" });
    expect(t.call(botCoreChannels.memoryTopics, { botId: bot.id })).toMatchObject({ topics: [{ name: "", count: 1 }] });
    const history = t.call<Array<{ id: string; changes: Array<{ op: string }> }>>(botCoreChannels.memoryHistory, { botId: bot.id });
    expect(history.map((row) => row.changes[0].op)).toEqual(["move", "add"]);
    expect(t.call(botCoreChannels.memoryHistoryUndo, { botId: bot.id, id: history[0].id })).toEqual({ kept: 0 });

    t.botCore.journal.record({ botId: bot.id, source: { kind: "execution", id: "e1" }, title: "检查 1.9", finishedAt: "2026-11-20T00:00:00.000Z" });
    expect(t.call(botCoreChannels.journal, { botId: bot.id })).toMatchObject([{ title: "检查 1.9" }]);

    t.call(botCoreChannels.skillSave, { botId: bot.id, name: "deploy-check", text: "---\ndescription: 发布前检查\n---\n# 步骤" });
    expect(t.call(botCoreChannels.skills, { botId: bot.id })).toMatchObject({ skills: [{ name: "deploy-check", description: "发布前检查" }] });
    expect(t.call(botCoreChannels.skillRead, { botId: bot.id, name: "deploy-check" })).toMatchObject({ text: expect.stringContaining("name: deploy-check") });
    t.call(botCoreChannels.skillsReveal, { botId: bot.id });
    expect(t.reveal).toHaveBeenCalledWith(t.botCore.skills.folder(bot.id));
    t.call(botCoreChannels.skillDelete, { botId: bot.id, name: "deploy-check" });
    expect(t.botCore.skills.list(bot.id)).toEqual([]);

    expect(t.call<unknown[]>(botCoreChannels.templates)).toHaveLength(19);
    expect(t.call(botCoreChannels.tidyUpGet, { botId: bot.id })).toBeNull();
    await expect(t.call<Promise<unknown>>(botCoreChannels.tidyUpDraft, { botId: bot.id })).rejects.toThrow(/大脑|不到两条/u);
  });

  it("gives every brain call the Bot's soul, skills and journal", () => {
    const t = setup();
    const { bot } = t.repository.createBot(draft({ name: "发布", responsibility: "管发布" }));
    t.botCore.saveSoul(bot.id, "# 发布\n\n管发布。\n\n## 绝不\n\n- 推 tag");
    t.botCore.skills.save(bot.id, { name: "deploy-check", text: "---\ndescription: 发布前检查\n---\n" });
    t.botCore.journal.record({ botId: bot.id, source: { kind: "execution", id: "e1" }, title: "检查 1.9", finishedAt: "2026-11-20T00:00:00.000Z" });
    expect(t.memory.notes(bot.id)).toMatchObject({ soul: expect.stringContaining("## 绝不"), skills: [{ name: "deploy-check", description: "发布前检查" }], journal: ["11-20 · 检查 1.9"] });
  });
});
