import { describe, expect, it } from "vitest";
import { isBotAnimal } from "./bot-animals";
import type { BotTemplateConnectorKind, BotTemplateText } from "./bot-core-contracts";
import { BOT_TEMPLATE_CATEGORIES, BOT_TEMPLATE_SKILL_LABELS, BOT_TEMPLATES, botTemplate, isBotTemplateSkill } from "./bot-templates";
import { isRepoRuleTrigger } from "./repo-rules";

const connectorKinds: readonly BotTemplateConnectorKind[] = ["github", "gitlab", "slack", "discord", "linear", "webhook"];

function expectBilingual(text: BotTemplateText | undefined) {
  expect(text).toMatchObject({ "zh-CN": expect.stringMatching(/\S/u), en: expect.stringMatching(/\S/u) });
}

describe("Bot template catalog", () => {
  it("contains 19 templates with unique IDs", () => {
    expect(BOT_TEMPLATES).toHaveLength(19);
    expect(new Set(BOT_TEMPLATES.map((template) => template.id)).size).toBe(19);
  });

  it.each(BOT_TEMPLATES)("validates the declarations for $id", (template) => {
    expect(template.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    expect(BOT_TEMPLATE_CATEGORIES).toContain(template.category);
    expect(isBotAnimal(template.animal)).toBe(true);
    for (const skill of template.skills) {
      expect(isBotTemplateSkill(skill)).toBe(true);
      expect(BOT_TEMPLATE_SKILL_LABELS).toHaveProperty(skill);
    }

    for (const text of [template.name, template.line, template.watches, template.does, template.reports, template.firstChat, template.triggerSummary, ...template.example]) {
      expectBilingual(text);
    }

    expect(template.connectors).toBeDefined();
    for (const connector of template.connectors ?? []) expect(connectorKinds).toContain(connector);
    for (const trigger of template.repoTriggers ?? []) expect(isRepoRuleTrigger(trigger)).toBe(true);
    if (template.needsSetup !== undefined) expect(typeof template.needsSetup).toBe("boolean");

    for (const schedule of template.schedules ?? []) {
      expectBilingual(schedule.name);
      expectBilingual(schedule.prompt);
      if (schedule.kind === "daily") {
        expect(schedule.localTime).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/u);
        expect(schedule.intervalMinutes).toBeUndefined();
        if (schedule.weekdaysOnly !== undefined) expect(typeof schedule.weekdaysOnly).toBe("boolean");
      } else {
        expect(schedule.kind).toBe("interval");
        expect(Number.isInteger(schedule.intervalMinutes)).toBe(true);
        expect(schedule.intervalMinutes).toBeGreaterThanOrEqual(15);
        expect(schedule.intervalMinutes).toBeLessThanOrEqual(43_200);
        expect(schedule.localTime).toBeUndefined();
        expect(schedule.weekdaysOnly).toBeUndefined();
      }
    }
  });

  it.each([
    ["ci-failures", "09:00", true],
    ["dependency-updates", "09:00", true],
    ["security-check", "09:00", true],
    ["workspace-cleanup", "16:00", true],
    ["release-readiness", "09:00", true],
    ["feedback-digest", "09:00", true],
    ["project-briefing", "15:00", true],
    ["unreviewed-work", "09:00", true],
    ["docs-upkeep", "10:00", true],
    ["backlog-cleanup", "09:00", true],
    ["standup", "09:00", true],
    ["followup", "16:00", false],
  ])("sets %s for %s (weekdays only: %s)", (id, localTime, weekdaysOnly) => {
    expect(botTemplate(id)?.schedules).toMatchObject([{ kind: "daily", localTime, weekdaysOnly }]);
  });

  it("declares PR, CI and deployment triggers with their setup requirements", () => {
    expect(botTemplate("pr-review")).toMatchObject({
      category: "coding", connectors: ["github", "gitlab"],
      repoTriggers: ["pr_opened", "review_requested", "head_updated"], needsSetup: true,
    });
    expect(botTemplate("ci-failures")).toMatchObject({
      category: "releases", connectors: ["github", "gitlab"], repoTriggers: ["ci_failed"], needsSetup: true,
      schedules: [{ name: { "zh-CN": "每周 CI 失败汇总", en: "Weekly CI failure digest" } }],
    });
    expect(botTemplate("security-check")).toMatchObject({
      connectors: ["github", "gitlab"], repoTriggers: ["pr_opened", "head_updated"],
    });
    expect(botTemplate("deploy-watch")).toMatchObject({
      category: "releases", connectors: ["github", "webhook"], needsSetup: true,
    });
    expect(botTemplate("deploy-watch")?.schedules ?? []).toHaveLength(0);
  });
});
