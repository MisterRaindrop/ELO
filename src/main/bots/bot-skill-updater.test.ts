import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotSkillStore, SKILL_ORIGIN_FILE, SkillVersionConflict, normalizeSkillText, sha256Text } from "./bot-skills";
import { BotSkillUpdater } from "./bot-skill-updater";
import { BOT_TEMPLATE_SKILL_TEXT } from "./bot-template-skills";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    fsyncSync: vi.fn(actual.fsyncSync),
    linkSync: vi.fn(actual.linkSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

const name = "status-brief";
const botId = "bot-1";
const now = () => new Date("2026-12-08T00:00:00.000Z");
const raw = (body: string) => `---\r\nname: old-name\r\ndescription: 状态简报\r\n---\r\n${body}\r\n`;
const text = (body: string) => normalizeSkillText(name, raw(body));
const roots: string[] = [];

function setup() {
  const root = fs.mkdtempSync(join(tmpdir(), "moshi-skill-updater-"));
  roots.push(root);
  const store = new BotSkillStore(root, now, "0.15.0");
  const dir = join(store.folder(botId), name);
  const path = join(dir, "SKILL.md");
  const marker = join(dir, SKILL_ORIGIN_FILE);
  const put = (contents: string | Buffer) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path, contents);
  };
  const updater = (body = "内置新版本", legacyNormalizedHashes?: Readonly<Record<string, readonly string[]>>) =>
    new BotSkillUpdater({
      store, listBots: () => [{ id: botId, name: "小狐", templateId: "planning" }], appVersion: "0.16.0",
      templateTexts: { [name]: raw(body) }, legacyNormalizedHashes, now,
    });
  const origin = () => JSON.parse(fs.readFileSync(marker, "utf8"));
  const backups = () => fs.readdirSync(dir).filter((entry) => entry.startsWith("SKILL.md.bak.")).sort();
  return { store, root, dir, path, marker, put, updater, origin, backups };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  vi.mocked(fs.fsyncSync).mockClear();
  vi.mocked(fs.renameSync).mockClear();
});

describe("BotSkillUpdater", () => {
  it("adopts current legacy bytes and upgrades only a known normalized historical baseline", () => {
    const current = setup();
    current.put(text("内置新版本"));
    expect(current.updater().scan()).toEqual({ checkedAt: now().toISOString(), autoUpdatedCount: 0, conflicts: [] });
    expect(current.origin()).toMatchObject({ writtenSha256: sha256Text(text("内置新版本")), skillId: name });

    const legacy = setup();
    legacy.put(text("旧版"));
    const updater = legacy.updater("内置新版本", { [name]: [sha256Text(text("旧版"))] });
    expect(updater.scan()).toMatchObject({ autoUpdatedCount: 1, conflicts: [] });
    expect(fs.readFileSync(legacy.path, "utf8")).toBe(text("内置新版本"));
    expect(legacy.origin()).toMatchObject({ writtenSha256: sha256Text(text("内置新版本")), appVersion: "0.16.0" });
    expect(legacy.backups()).toEqual([]);
    expect(updater.scan()).toMatchObject({ autoUpdatedCount: 0, conflicts: [] });
  });

  it("uses the frozen released hashes by default and the written hash for new installs", () => {
    const { store, path, put, updater, origin } = setup();
    put(normalizeSkillText(name, BOT_TEMPLATE_SKILL_TEXT[name]));
    expect(updater().scan().autoUpdatedCount).toBe(1);
    store.delete(botId, name);
    store.installTemplateSkills(botId, [name]);
    expect(updater("下一版", {}).scan().autoUpdatedCount).toBe(1);
    expect(fs.readFileSync(path, "utf8")).toBe(text("下一版"));
    expect(origin().writtenSha256).toBe(sha256Text(text("下一版")));
  });

  it("reports unknown bytes, including a user copy that no longer has front matter", () => {
    const { put, updater, path, marker } = setup();
    put("用户的内容");
    expect(updater().scan()).toMatchObject({ autoUpdatedCount: 0, conflicts: [{
      botId, botName: "小狐", skillName: name, currentText: "用户的内容", currentSha256: sha256Text("用户的内容"),
      bundledText: text("内置新版本"), bundledSha256: sha256Text(text("内置新版本")), updatedAt: expect.any(String),
    }] });
    expect(fs.readFileSync(path, "utf8")).toBe("用户的内容");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("ignores only the selected bundle and never uses an ignore as a written baseline", () => {
    const { put, updater, origin, path } = setup();
    put(text("我的版本"));
    const current = updater();
    const [{ bundledSha256 }] = current.scan().conflicts;
    const listener = vi.fn();
    const off = current.onChange(listener);
    expect(current.ignoreConflict({ botId, skillName: name, bundledSha256 }).conflicts).toEqual([]);
    expect(origin()).toHaveProperty("ignoredBundledSha256", bundledSha256);
    expect(origin()).not.toHaveProperty("writtenSha256");
    expect(listener).toHaveBeenCalledWith(current.getState());
    off();
    expect(updater().scan().conflicts).toEqual([]);
    const next = updater("更新后的包");
    expect(next.scan().conflicts).toHaveLength(1);
    expect(() => next.ignoreConflict({ botId, skillName: name, bundledSha256 })).toThrow(/内置技能版本已变化/u);
    expect(fs.readFileSync(path, "utf8")).toBe(text("我的版本"));
  });

  it("keeps the original bytes in a backup, updates the marker and publishes the rescanned state", () => {
    const { dir, path, put, updater, origin, backups } = setup();
    const custom = Buffer.concat([Buffer.from(text("我的版本")), Buffer.from([0xff, 0xfe])]);
    put(custom);
    const current = updater();
    const [conflict] = current.scan().conflicts;
    current.ignoreConflict({ botId, skillName: name, bundledSha256: conflict.bundledSha256 });
    const existingBackup = "SKILL.md.bak.2026-12-08T00-00-00.000Z";
    fs.writeFileSync(join(dir, existingBackup), "existing backup");
    const listener = vi.fn();
    current.onChange(listener);
    expect(current.backupAndUpdate({ botId, skillName: name, expectedCurrentSha256: conflict.currentSha256 }).conflicts).toEqual([]);
    expect(backups()).toEqual([existingBackup, `${existingBackup}.1`]);
    expect(fs.readFileSync(join(dir, existingBackup), "utf8")).toBe("existing backup");
    expect(fs.readFileSync(join(dir, `${existingBackup}.1`))).toEqual(custom);
    expect(fs.readFileSync(path, "utf8")).toBe(conflict.bundledText);
    expect(origin()).not.toHaveProperty("ignoredBundledSha256");
    expect(origin().writtenSha256).toBe(conflict.bundledSha256);
    expect(listener).toHaveBeenCalledExactlyOnceWith(current.getState());
  });

  it("fails a stale manual request before creating any backup", () => {
    const { put, updater, backups, path } = setup();
    put(text("第一稿"));
    const current = updater();
    const [conflict] = current.scan().conflicts;
    put(text("第二稿"));
    expect(() => current.backupAndUpdate({ botId, skillName: name, expectedCurrentSha256: conflict.currentSha256 })).toThrow(/版本冲突/u);
    expect(backups()).toEqual([]);
    expect(fs.readFileSync(path, "utf8")).toBe(text("第二稿"));
  });

  it("preserves a concurrent edit made after the backup was committed", async () => {
    const { dir, put, updater, backups, path, marker } = setup();
    put(text("原稿"));
    const current = updater();
    const [conflict] = current.scan().conflicts;
    const { fsyncSync } = await vi.importActual<typeof fs>("node:fs");
    vi.mocked(fs.fsyncSync).mockImplementationOnce(fsyncSync).mockImplementationOnce((fd) => {
      fsyncSync(fd);
      expect(backups()).toHaveLength(1);
      fs.writeFileSync(path, text("并行编辑"));
    });
    expect(() => current.backupAndUpdate({ botId, skillName: name, expectedCurrentSha256: conflict.currentSha256 })).toThrow(/版本冲突/u);
    expect(fs.readFileSync(join(dir, backups()[0]), "utf8")).toBe(text("原稿"));
    expect(fs.readFileSync(path, "utf8")).toBe(text("并行编辑"));
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("checks CAS again after staging an automatic update and reports the intervening edit", async () => {
    const { put, path, marker, dir, updater } = setup();
    put(text("旧版"));
    const { fsyncSync } = await vi.importActual<typeof fs>("node:fs");
    vi.mocked(fs.fsyncSync).mockImplementationOnce((fd) => {
      fsyncSync(fd);
      fs.writeFileSync(path, text("提交前修改"));
    });
    expect(updater("内置新版本", { [name]: [sha256Text(text("旧版"))] }).scan()).toMatchObject({
      autoUpdatedCount: 0, conflicts: [{ currentText: text("提交前修改") }],
    });
    expect(fs.readFileSync(path, "utf8")).toBe(text("提交前修改"));
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(["SKILL.md"]);
  });

  it("commits the backup first and recovers a missing marker after an interrupted replacement", async () => {
    const { dir, put, updater, origin, backups, path, marker } = setup();
    put(text("旧内容"));
    const current = updater();
    const [conflict] = current.scan().conflicts;
    const { linkSync, renameSync } = await vi.importActual<typeof fs>("node:fs");
    vi.mocked(fs.renameSync).mockImplementationOnce((source, target) => {
      expect(String(target)).toContain("SKILL.md.bak.");
      expect(fs.readFileSync(path, "utf8")).toBe(text("旧内容"));
      renameSync(source, target);
    }).mockImplementationOnce((_source, target) => {
      expect(target).toBe(marker);
      throw new Error("simulated interruption");
    });
    vi.mocked(fs.linkSync).mockImplementationOnce((source, target) => {
      expect(target).toBe(path);
      expect(backups()).toHaveLength(1);
      linkSync(source, target);
    });
    expect(() => current.backupAndUpdate({ botId, skillName: name, expectedCurrentSha256: conflict.currentSha256 })).toThrow("simulated interruption");
    expect(fs.readFileSync(join(dir, backups()[0]), "utf8")).toBe(text("旧内容"));
    expect(fs.readFileSync(path, "utf8")).toBe(conflict.bundledText);
    expect(updater().scan()).toMatchObject({ autoUpdatedCount: 0, conflicts: [] });
    expect(origin().writtenSha256).toBe(conflict.bundledSha256);
  });

  it("skips missing and renamed skills and rejects linked directories, files and markers", () => {
    const { store, dir, root, path, marker, put, updater } = setup();
    const current = updater();
    expect(current.scan().conflicts).toEqual([]);
    expect(fs.existsSync(store.folder(botId))).toBe(false);
    store.installTemplateSkills(botId, [name]);
    store.save(botId, { name: "renamed", previousName: name, text: text("改名") });
    expect(current.scan().conflicts).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
    const externalDir = join(root, "outside");
    fs.mkdirSync(externalDir);
    const externalFile = join(externalDir, "SKILL.md");
    fs.writeFileSync(externalFile, text("外部版本"));
    fs.symlinkSync(externalDir, dir, "dir");
    expect(current.scan().conflicts).toEqual([]);
    expect(() => current.backupAndUpdate({ botId, skillName: name, expectedCurrentSha256: sha256Text(text("外部版本")) })).toThrow(/符号链接/u);
    fs.unlinkSync(dir);
    fs.mkdirSync(dir);
    fs.symlinkSync(externalFile, path, "file");
    expect(current.scan().conflicts).toEqual([]);
    expect(() => current.backupAndUpdate({ botId, skillName: name, expectedCurrentSha256: sha256Text(text("外部版本")) })).toThrow(/符号链接/u);
    fs.unlinkSync(path);
    put(text("当前版本"));
    fs.symlinkSync(externalFile, marker, "file");
    expect(current.scan().conflicts).toEqual([]);
    expect(() => current.backupAndUpdate({ botId, skillName: name, expectedCurrentSha256: sha256Text(text("当前版本")) })).toThrow(/符号链接/u);
    expect(fs.readFileSync(externalFile, "utf8")).toBe(text("外部版本"));
  });

  it("preserves concurrent external edits and never resurrects concurrent deletions in the final swap window", () => {
    const { store, path, put, updater } = setup();
    store.installTemplateSkills(botId, [name]);
    const v2 = { [name]: text("内置新版") };

    // External editor saves a new version right after final validate() and before swap.
    const edited = text("外部刚保存的编辑");
    let injected = false;
    const editRace = new BotSkillUpdater({
      store,
      listBots: () => [{ id: botId, name: "助手" }],
      appVersion: "0.17.0",
      templateTexts: v2,
      now: () => new Date("2026-06-01T12:00:00.000Z"),
      beforeReplace: () => {
        if (injected) return;
        injected = true;
        fs.writeFileSync(path, edited, "utf8");
      },
    });
    const scanAfterEditRace = editRace.scan();
    expect(scanAfterEditRace.autoUpdatedCount).toBe(0);
    expect(fs.readFileSync(path, "utf8")).toBe(edited);
    expect(scanAfterEditRace.conflicts).toHaveLength(1);
    expect(scanAfterEditRace.conflicts[0].currentText).toBe(edited);

    // Concurrent edit during manual backupAndUpdate throws conflict and preserves the latest external save.
    const newerEdit = text("备份窗口期的新编辑");
    const backupRace = new BotSkillUpdater({
      store,
      listBots: () => [{ id: botId, name: "助手" }],
      appVersion: "0.17.0",
      templateTexts: v2,
      now: () => new Date("2026-06-01T12:01:00.000Z"),
      beforeReplace: () => {
        fs.writeFileSync(path, newerEdit, "utf8");
      },
    });
    expect(() => backupRace.backupAndUpdate({
      botId,
      skillName: name,
      expectedCurrentSha256: scanAfterEditRace.conflicts[0].currentSha256,
    })).toThrow(SkillVersionConflict);
    expect(fs.readFileSync(path, "utf8")).toBe(newerEdit);

    // External deletion right after final validate() and before swap must not resurrect SKILL.md.
    const fresh = setup();
    fresh.put(text("旧基线"));
    const deleteRace = new BotSkillUpdater({
      store: fresh.store,
      listBots: () => [{ id: botId, name: "助手" }],
      appVersion: "0.17.0",
      templateTexts: v2,
      legacyNormalizedHashes: { [name]: [sha256Text(text("旧基线"))] },
      now: () => new Date("2026-06-01T12:02:00.000Z"),
      beforeReplace: () => {
        fs.unlinkSync(fresh.path);
      },
    });
    const scanAfterDelete = deleteRace.scan();
    expect(scanAfterDelete.autoUpdatedCount).toBe(0);
    expect(fs.existsSync(fresh.path)).toBe(false);
    expect(fresh.updater().scan().conflicts).toEqual([]);
  });

  it("refreshes conflict snapshot for one Bot after interactive edit, rename, or delete without mutating other skills", () => {
    const { store, put, updater } = setup();
    put(text("自定义冲突内容"));
    const current = updater();
    expect(current.scan().conflicts).toHaveLength(1);

    const events: number[] = [];
    current.onChange((snap) => events.push(snap.conflicts.length));
    store.delete(botId, name);
    const refreshed = current.refreshBot(botId);
    expect(refreshed.conflicts).toEqual([]);
    expect(events).toEqual([0]);
  });
});
