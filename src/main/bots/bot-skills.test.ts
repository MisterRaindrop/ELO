import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BOT_TEMPLATE_SKILLS, BOT_TEMPLATES } from "../../shared/bot-templates";
import { BotSkillStore, SKILL_ORIGIN_FILE, normalizeSkillText, sha256Text, skillFrontMatter } from "./bot-skills";
import { BOT_TEMPLATE_SKILL_TEXT } from "./bot-template-skills";

const roots: string[] = [];
function store(): { skills: BotSkillStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "moshi-bot-skills-"));
  roots.push(root);
  return { skills: new BotSkillStore(root), root };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const skill = (description: string, body = "# 做法\n\n先读再改。") => `---\nname: whatever\ndescription: ${description}\n---\n\n${body}\n`;

describe("BotSkillStore", () => {
  it("saves a skill under its own name, lists it, reads it back and deletes it", () => {
    const { skills } = store();
    expect(skills.list("bot-1")).toEqual([]);
    const saved = skills.save("bot-1", { name: "deploy-check", text: skill("发布前检查") });
    expect(saved).toMatchObject({ name: "deploy-check", description: "发布前检查", path: expect.stringMatching(/bot-1[/\\]skills[/\\]deploy-check[/\\]SKILL\.md$/u) });
    // The front matter names the folder, whatever the text said.
    expect(skillFrontMatter(skills.read("bot-1", "deploy-check").text)?.fields.get("name")).toBe("deploy-check");
    expect(skills.view("bot-1").skills.map((item) => item.name)).toEqual(["deploy-check"]);
    expect(skills.list("bot-2")).toEqual([]);
    skills.delete("bot-1", "deploy-check");
    expect(skills.list("bot-1")).toEqual([]);
  });

  it("renames a skill's folder, refusing a name that is taken, invalid, or a skill without a description", () => {
    const { skills } = store();
    skills.save("bot-1", { name: "a", text: skill("甲") });
    skills.save("bot-1", { name: "b", text: skill("乙") });
    expect(() => skills.save("bot-1", { name: "b", text: skill("甲"), previousName: "a" })).toThrow(/已经有/u);
    skills.save("bot-1", { name: "c", text: skill("丙"), previousName: "a" });
    expect(skills.list("bot-1").map((item) => item.name)).toEqual(["b", "c"]);
    expect(() => skills.save("bot-1", { name: "Bad Name", text: skill("x") })).toThrow(/小写字母/u);
    expect(() => skills.save("bot-1", { name: "x", text: "没有 front matter" })).toThrow(/description/u);
    expect(() => skills.save("bot-1", { name: "x", text: "---\nname: x\n---\nbody" })).toThrow(/description/u);
    expect(() => skills.save("bot-1", { name: "x", text: skill(`token: ghp_${"test".repeat(8)}1`) })).toThrow(/秘密/u);
    expect(() => skills.read("bot-1", "../etc")).toThrow(/无效/u);
    expect(() => skills.folder("../../x")).toThrow(/无效/u);
  });

  it("lists only real skill folders with a readable SKILL.md, never links", () => {
    const { skills, root } = store();
    const folder = join(root, "bot-1", "skills");
    mkdirSync(join(folder, "real"), { recursive: true });
    writeFileSync(join(folder, "real", "SKILL.md"), skill("真的"));
    mkdirSync(join(folder, "no-description"));
    writeFileSync(join(folder, "no-description", "SKILL.md"), "---\nname: no-description\n---\n");
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "SKILL.md"), skill("外面的"));
    symlinkSync(outside, join(folder, "linked"));
    expect(skills.list("bot-1").map((item) => item.name)).toEqual(["real"]);
  });

  it("copies every template skill, each declaring its own name and a description", () => {
    const { skills } = store();
    expect(skills.installTemplateSkills("bot-1", [...BOT_TEMPLATE_SKILLS, "not-a-template-skill"])).toEqual([...BOT_TEMPLATE_SKILLS]);
    expect(skills.list("bot-1").map((item) => item.name).sort()).toEqual([...BOT_TEMPLATE_SKILLS].sort());
    for (const name of BOT_TEMPLATE_SKILLS) {
      expect(skillFrontMatter(BOT_TEMPLATE_SKILL_TEXT[name])?.fields.get("name")).toBe(name);
      expect(readFileSync(join(skills.folder("bot-1"), name, "SKILL.md"), "utf8")).toContain("## ");
    }
    // A skill the user already changed stays as it is.
    skills.save("bot-2", { name: "bug-reproduction", text: skill("我改过的") });
    expect(skills.installTemplateSkills("bot-2", ["bug-reproduction"])).toEqual([]);
    expect(skills.list("bot-2")[0].description).toBe("我改过的");
    // Every template names template skills.
    for (const template of BOT_TEMPLATES) expect(template.skills.every((name) => (BOT_TEMPLATE_SKILLS as readonly string[]).includes(name))).toBe(true);
    expect(skills.templateSkills("pr-review")).toEqual(["pr-review-checklist"]);
    expect(skills.templateSkills("pr-review", [])).toEqual([]);
    expect(skills.templateSkills("nope")).toEqual([]);
  });

  it("tells an Agent on this Mac where each SKILL.md is, and one elsewhere the skills' text", () => {
    const { skills } = store();
    expect(skills.agentNote("bot-1", "小狐", "local")).toBe("");
    skills.save("bot-1", { name: "deploy-check", text: skill("发布前检查", "# 发布前\n\n先跑 npm test。") });
    const local = skills.agentNote("bot-1", "小狐", "local");
    expect(local).toContain("Bot“小狐”有自己的技能");
    expect(local).toMatch(/- deploy-check：发布前检查 → 先读 .*deploy-check[/\\]SKILL\.md/u);
    const remote = skills.agentNote("bot-1", "小狐", "remote");
    expect(remote).toContain("### deploy-check\n发布前检查\n\n# 发布前\n\n先跑 npm test。");
    expect(remote).not.toContain("SKILL.md\n");
    skills.save("bot-1", { name: "huge", text: skill("很长", "长".repeat(13_000)) });
    expect(skills.agentNote("bot-1", "小狐", "remote")).toContain("篇幅所限没有附上全文的技能：huge（很长）");
  });

  it("keeps the other front matter fields when it names a skill", () => {
    expect(normalizeSkillText("x", "---\nname: old\ndescription: d\nallowed-tools: Read\n---\nbody")).toBe("---\nname: x\ndescription: d\nallowed-tools: Read\n---\n\nbody");
  });

  it("uses the on-disk version for optimistic saves, including edits that rename the skill", () => {
    const { skills } = store();
    const { path } = skills.save("bot-1", { name: "original", text: skill("旧描述") });
    const read = skills.read("bot-1", "original");
    expect(read.sha256).toBe(sha256Text(readFileSync(path, "utf8")));
    const changed = normalizeSkillText("original", skill("外部修改"));
    writeFileSync(path, changed);
    expect(() => skills.save("bot-1", {
      previousName: "original", name: "renamed", text: read.text, expectedSha256: read.sha256,
    })).toThrow(/版本冲突/u);
    expect(skills.list("bot-1").map(({ name }) => name)).toEqual(["original"]);
    expect(readFileSync(path, "utf8")).toBe(changed);
    expect(skills.save("bot-1", {
      previousName: "original", name: "renamed", text: read.text, expectedSha256: sha256Text(changed),
    }).name).toBe("renamed");
    expect(() => skills.save("bot-1", { name: "original", text: read.text, expectedSha256: read.sha256 })).toThrow(/版本冲突/u);
  });

  it("refuses to save through links at every level of the skill path", () => {
    const { root } = store();
    const outside = join(root, "outside");
    const target = join(outside, "bot-1", "skills", "real");
    mkdirSync(target, { recursive: true });
    const externalFile = join(target, "SKILL.md");
    const original = skill("外部");
    writeFileSync(externalFile, original);
    const save = (directory: string, botId: string, name = "real") =>
      new BotSkillStore(directory).save(botId, { name, text: skill("修改") });

    const linkedRoot = join(root, "linked-root");
    symlinkSync(outside, linkedRoot, "dir");
    expect(() => save(linkedRoot, "bot-1")).toThrow(/符号链接/u);
    symlinkSync(join(outside, "bot-1"), join(root, "linked-bot"), "dir");
    expect(() => save(root, "linked-bot")).toThrow(/符号链接/u);
    mkdirSync(join(root, "bot-2", "skills"), { recursive: true });
    mkdirSync(join(root, "bot-3"));
    symlinkSync(join(outside, "bot-1", "skills"), join(root, "bot-3", "skills"), "dir");
    expect(() => save(root, "bot-3")).toThrow(/符号链接/u);
    symlinkSync(target, join(root, "bot-2", "skills", "linked"), "dir");
    expect(() => save(root, "bot-2", "linked")).toThrow(/符号链接/u);
    mkdirSync(join(root, "bot-2", "skills", "real"));
    symlinkSync(externalFile, join(root, "bot-2", "skills", "real", "SKILL.md"), "file");
    expect(() => save(root, "bot-2")).toThrow(/符号链接/u);
    expect(readFileSync(externalFile, "utf8")).toBe(original);
  });

  it("installs an origin marker with the normalized bytes and the app version", () => {
    const { root } = store();
    const skills = new BotSkillStore(root, () => new Date("2026-12-08T00:00:00.000Z"), "0.16.0");
    const name = "status-brief";
    skills.installTemplateSkills("bot-1", [name]);
    const directory = join(skills.folder("bot-1"), name);
    expect(JSON.parse(readFileSync(join(directory, SKILL_ORIGIN_FILE), "utf8"))).toEqual({
      version: 1, source: "bot-template", skillId: name, appVersion: "0.16.0",
      writtenSha256: sha256Text(readFileSync(join(directory, "SKILL.md"), "utf8")), updatedAt: "2026-12-08T00:00:00.000Z",
    });
  });
});
