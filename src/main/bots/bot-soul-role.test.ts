import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { draftIdentity, suggestIdentity, createBotWithIdentity } from "./bot-new";
import { CoreDatabase, chatThreadSendersSchemaVersion } from "../core/database";
import { BotImportPreviews } from "./sharing/bot-package-import";
import { cleanupSharingWorlds, sharingWorld } from "./sharing/bot-sharing.test-support";
import { withoutInsertedRole } from "../../shared/bot-soul";
import { BotTidyUpService } from "./bot-memory-tidy-up";

afterEach(cleanupSharingWorlds);
const role = "负责发布检查";
const oldSoul = `# 发布\n\n${role}\n\n## 我怎么做事\n\n- 先看 CI\n\n## 绝不\n\n- 自己发布\n`;
const cleanSoul = oldSoul.replace(`${role}\n\n`, "");

it("compares only trimmed exact lines, preserves CRLF and is idempotent", () => {
  const text = oldSoul.replace(role, `  ${role}  `).replace(/\n/gu, "\r\n");
  const cleaned = withoutInsertedRole(text, "发布", ` ${role} `);
  expect(cleaned).toBe(cleanSoul.replace(/\n/gu, "\r\n"));
  expect(withoutInsertedRole(cleaned, "发布", role)).toBe(cleaned);
});

it("drafts roles separately from template and brain-generated souls, including a repeated suggestion", async () => {
  const local = draftIdentity({ purpose: role, templateId: "pr-review", bots: [] });
  expect(local.soul.split("\n")).not.toContain(role);
  let prompt = "";
  const deps = { bots: () => [], brain: { structured: (async (call: { prompt: string }) => {
    prompt = call.prompt;
    return { name: "发布", purpose: role, soul: oldSoul };
  }) as never } };
  for (let i = 0; i < 2; i += 1) {
    expect((await suggestIdentity(deps, { purpose: role })).soul).toBe(cleanSoul);
  }
  expect(prompt).toContain("不要重复 purpose");
});

it("removes an exact role paragraph even when the brain returns the old generated format", async () => {
  const suggestion = await suggestIdentity({ bots: () => [], brain: { structured: (async () => ({ name: "发布", purpose: role, soul: oldSoul })) as never } }, { purpose: role });
  expect(suggestion.by).toBe("brain");
  expect(suggestion.soul).toBe(cleanSoul);
});

it("saving or rewriting a soul preserves the one-line role", () => {
  const t = sharingWorld();
  const { bot } = t.makeBot("发布", { responsibility: role });
  for (const text of ["# 发布\n\n先看 CI，再报告风险。", "# 发布\n\n只报告能复现的问题。"]) {
    t.botCore.saveSoul(bot.id, text);
    expect(t.repository.getBot(bot.id)?.responsibility).toBe(role);
  }
});

it("creates from an old generated identity card without copying the role into the saved soul", () => {
  const t = sharingWorld();
  const made = createBotWithIdentity(t.botCore, { draft: { name: "发布", avatar: "fox", avatarKind: "animal", responsibility: role, environment: "本机" }, soul: oldSoul });
  expect(made.bot.responsibility).toBe(role);
  expect(t.botCore.souls.get(made.bot.id).text).toBe(cleanSoul);
});

it("keeps the one-line role when a soul is saved or rewritten and does not invent a fallback soul", () => {
  const t = sharingWorld();
  const { bot } = t.makeBot("发布", { responsibility: role });
  expect(t.botCore.souls.text(bot.id)).toBe("");
  t.botCore.saveSoul(bot.id, "# 发布\n\n先看 CI，再报告风险。");
  t.botCore.saveSoul(bot.id, "# 发布\n\n只报告能复现的问题。");
  expect(t.repository.getBot(bot.id)?.responsibility).toBe(role);
  const made = createBotWithIdentity(t.botCore, { draft: { ...bot, name: "发布 2" }, templateId: "pr-review" });
  expect(t.botCore.souls.text(made.bot.id).split("\n")).not.toContain(role);
});

it("keeps the template's role when creating directly without a role, independently of the soul", () => {
  const t = sharingWorld();
  const made = createBotWithIdentity(t.botCore, { draft: { name: "审查", avatar: "owl", avatarKind: "animal", responsibility: "", environment: "本机" }, templateId: "pr-review" });
  expect(made.bot.responsibility).toBe("审核请你审的 PR，列出有风险的改动。");
  expect(t.botCore.souls.text(made.bot.id)).not.toContain(made.bot.responsibility);
});

it("pins tidy-up's existing behaviour: it moves memory and never rewrites the soul", async () => {
  const t = sharingWorld();
  const { bot } = t.makeBot("发布", { responsibility: role });
  t.botCore.souls.save(bot.id, oldSoul);
  t.memory.apply(bot.id, "chat", [{ op: "add", id: "", text: "项目用 npm" }, { op: "add", id: "", text: "发布看 CI" }]);
  const tidy = new BotTidyUpService({ core: t.core, memory: t.memory, botName: () => "发布", soul: () => oldSoul, brain: { structured: (async () => ({ ops: [] })) as never } });
  const draft = await tidy.draft(bot.id);
  tidy.apply(bot.id, draft.id);
  expect(t.botCore.souls.get(bot.id).text).toBe(oldSoul);
  expect(t.repository.getBot(bot.id)?.responsibility).toBe(role);
});

it("imports the known generated format without its repeated role and leaves other text intact", () => {
  const t = sharingWorld();
  const imports = new BotImportPreviews({ core: t.botCore, shares: t.shares, schedules: t.schedules });
  for (const [soul, expected] of [[oldSoul, cleanSoul], [oldSoul.replace(role, `${role}。`), oldSoul.replace(role, `${role}。`)]]) {
    const preview = imports.preview({ origin: { kind: "folder", path: "test" }, name: "发布", purpose: role, soul: { text: soul, leftOut: 0 }, skills: [], memory: [], schedules: [], settings: {}, hosts: [], notIncluded: [], flags: [] });
    const made = imports.apply({ previewId: preview.previewId, name: preview.suggestedName });
    expect(t.botCore.souls.text(made.bot.id)).toBe(expected.trim());
    expect(made.bot.responsibility).toBe(role);
  }
});

it("migrates only the exact generated role line once, preserving similar text and all other records", () => {
  const root = mkdtempSync(join(tmpdir(), "moshi-soul-cleanup-"));
  const path = join(root, "core.sqlite");
  try {
    const before = new CoreDatabase(path);
    const insert = before.db.prepare("INSERT INTO bots (id, name, avatar, responsibility, created_at, updated_at) VALUES (?, '发布', 'fox', ?, 'old', 'old')");
    const souls = before.db.prepare("INSERT INTO bot_souls (bot_id, text, template_id, updated_at) VALUES (?, ?, 'pr-review', 'saved')");
    const variants = [oldSoul, oldSoul.replace(role, `${role}。`), `# 发布\n\n用户前言\n\n${role}\n`, `# 发布\n\n- ${role}\n`, `${role}\n`, oldSoul.replace("# 发布", "# 旧名字"), oldSoul.replace(role, `${role}\n另一行`)];
    variants.forEach((soul, i) => { insert.run(`b${i}`, role); souls.run(`b${i}`, soul); });
    // Last shipped version, before the one-time cleanup and weekly setting exist.
    before.db.exec(`PRAGMA user_version = ${chatThreadSendersSchemaVersion}`);
    before.close();
    const after = new CoreDatabase(path);
    const rows = after.db.prepare("SELECT text, template_id, updated_at FROM bot_souls ORDER BY bot_id").all();
    expect(rows).toEqual(variants.map((text, i) => ({ text: i === 0 ? cleanSoul : text, template_id: "pr-review", updated_at: "saved" })));
    expect(after.db.prepare("SELECT DISTINCT responsibility FROM bots").all()).toEqual([{ responsibility: role }]);
    after.db.prepare("UPDATE bot_souls SET text = ? WHERE bot_id = 'b0'").run(oldSoul);
    after.close();
    const again = new CoreDatabase(path);
    expect(again.db.prepare("SELECT text FROM bot_souls WHERE bot_id = 'b0'").get()).toEqual({ text: oldSoul });
    again.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
