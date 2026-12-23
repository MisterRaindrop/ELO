// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// A Bot's own skills: one folder per Bot in Moshi's data directory, skills/<name>/SKILL.md, in the
// SKILL.md format Claude Code and Codex both read. Moshi's Agents work in the user's projects (and on
// other machines), so nothing is linked into a project: the Agent a Bot drives is told about the Bot's
// skills in the instructions it is sent, by path on this Mac and with their text elsewhere.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { version as bundledAppVersion } from "../../../package.json";
import { BOT_SKILL_MAX_BYTES, BOT_SKILLS_MAX, type BotSkillSummary, type BotSkillsView } from "../../shared/bot-core-contracts";
import { botTemplate, isBotTemplateSkill } from "../../shared/bot-templates";
import { holdsSecret } from "./BotMemory";
import { BOT_TEMPLATE_SKILL_TEXT } from "./bot-template-skills";

/** Skill names as Claude Code and Codex accept them: lowercase letters, digits and hyphens. */
const SKILL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
const SAFE_ID = /^[A-Za-z0-9._-]{1,200}$/u;
/** How much skill text the instructions to an Agent on another machine carry. */
export const SKILLS_INLINE_BUDGET = 12_000;
export const SKILL_ORIGIN_FILE = ".moshi-origin.json";

export interface BotSkillOrigin {
  version: 1;
  source: "bot-template";
  skillId: string;
  appVersion: string;
  // A legacy copy with unknown provenance can record an ignore without claiming a written baseline.
  writtenSha256?: string;
  ignoredBundledSha256?: string;
  updatedAt: string;
}

export function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha256Text(text: string): string {
  return sha256Bytes(Buffer.from(text, "utf8"));
}

export class SkillVersionConflict extends Error {
  constructor() {
    super("技能版本冲突，请重新打开技能或刷新更新列表后再试");
  }
}

export function lstatIfPresent(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function assertDirectory(path: string): void {
  if (!lstatSync(path).isDirectory()) throw new Error("技能路径必须是真实目录，不能使用符号链接");
}

function realDirectoryPath(root: string, segments: readonly string[], createMissing = false): string {
  if (segments.some((segment) => !SAFE_ID.test(segment) || segment === "." || segment === ".." ||
      (process.platform === "win32" && segment.endsWith(".")))) {
    throw new Error("无效的技能路径");
  }
  let directory = resolve(root);
  if (createMissing && !lstatIfPresent(directory)) mkdirSync(directory, { recursive: true });
  assertDirectory(directory);
  for (const segment of segments) {
    directory = join(directory, segment);
    if (createMissing && !lstatIfPresent(directory)) mkdirSync(directory);
    assertDirectory(directory);
  }
  return directory;
}

export function assertOptionalRegularFile(path: string): void {
  const file = lstatIfPresent(path);
  if (file && !file.isFile()) throw new Error("技能文件必须是普通文件，不能使用符号链接");
}

export function assertRealNoSymlinkPath(root: string, segments: readonly string[]): string {
  const directory = realDirectoryPath(root, segments);
  assertOptionalRegularFile(join(directory, "SKILL.md"));
  return directory;
}

export function readRegularFile(path: string): { bytes: Buffer; updatedAt: string } {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const file = fstatSync(fd);
    if (!file.isFile()) throw new Error("技能文件必须是普通文件");
    return { bytes: readFileSync(fd), updatedAt: file.mtime.toISOString() };
  } finally {
    closeSync(fd);
  }
}

export function fsyncDirectory(dirPath: string): void {
  try {
    const fd = openSync(dirPath, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "EBADF" && code !== "EISDIR" && code !== "EPERM") throw error;
  }
}

export function writeSkillFileAtomically(path: string, contents: string | Buffer, validate: () => void): void {
  validate();
  const dir = dirname(path);
  const temporary = join(dir, `.${basename(path)}.${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    validate();
    renameSync(temporary, path);
    fsyncDirectory(dir);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* Preserve the write error. */ }
    throw error;
  }
}

function restoreDisplacedSkill(displaced: string, path: string, dir: string): void {
  try {
    linkSync(displaced, path);
    try { rmSync(displaced, { force: true }); } catch { /* Best-effort cleanup after restore. */ }
    fsyncDirectory(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      if (!basename(displaced).startsWith("SKILL.md.bak.")) {
        const recovery = join(dir, `SKILL.md.bak.recovery-${Date.now()}-${randomUUID().slice(0, 8)}`);
        try {
          renameSync(displaced, recovery);
          fsyncDirectory(dir);
        } catch { /* Preserve displaced bytes rather than deleting them. */ }
      }
      return;
    }
    try {
      renameSync(displaced, path);
      fsyncDirectory(dir);
    } catch { /* Preserve displaced bytes rather than deleting them. */ }
  }
}

/**
 * Replaces an existing skill file only if the exact displaced file matches `expectedSha256`.
 * A concurrent deletion fails with SkillVersionConflict without resurrecting the file;
 * a concurrent edit is detected after displacement and restored intact.
 */
export function replaceSkillFileAtomically(
  path: string,
  contents: string | Buffer,
  expectedSha256: string,
  validate: () => void,
  options: { backupPath?: string; beforeSwap?: () => void } = {},
): void {
  validate();
  const dir = dirname(path);
  const temporary = join(dir, `.${basename(path)}.${randomUUID()}.tmp`);
  const displaced = options.backupPath ?? join(dir, `.${basename(path)}.${randomUUID()}.prev`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    validate();
    if (options.backupPath && lstatIfPresent(options.backupPath)) {
      throw new Error("技能备份文件已存在，请重试");
    }
    options.beforeSwap?.();
    try {
      renameSync(path, displaced);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new SkillVersionConflict();
      throw error;
    }
    fsyncDirectory(dir);

    let actualSha: string;
    try {
      actualSha = sha256Bytes(readRegularFile(displaced).bytes);
    } catch {
      restoreDisplacedSkill(displaced, path, dir);
      throw new SkillVersionConflict();
    }
    if (actualSha !== expectedSha256) {
      restoreDisplacedSkill(displaced, path, dir);
      throw new SkillVersionConflict();
    }

    try {
      // Exclusive link: if a concurrent writer created a new SKILL.md after displacement,
      // linkSync fails atomically with EEXIST rather than clobbering the concurrent write.
      linkSync(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        if (!options.backupPath) {
          try { rmSync(displaced, { force: true }); } catch { /* ignore */ }
        }
        fsyncDirectory(dir);
        throw new SkillVersionConflict();
      }
      restoreDisplacedSkill(displaced, path, dir);
      throw error;
    }
    try { rmSync(temporary, { force: true }); } catch { /* ignore */ }
    fsyncDirectory(dir);

    if (!options.backupPath) {
      try {
        // Re-check the displaced inode before unlinking: if an external editor held an open fd
        // and wrote to the old inode after our first hash check, preserve it as a recovery backup.
        if (sha256Bytes(readRegularFile(displaced).bytes) !== expectedSha256) {
          const recovery = join(dir, `SKILL.md.bak.recovery-${Date.now()}-${randomUUID().slice(0, 8)}`);
          renameSync(displaced, recovery);
        } else {
          rmSync(displaced, { force: true });
        }
        fsyncDirectory(dir);
      } catch { /* Preserve displaced bytes if re-verification fails. */ }
    }
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* Preserve the write error. */ }
    throw error;
  }
}

export function isSkillName(value: unknown): value is string {
  return typeof value === "string" && SKILL_NAME.test(value);
}

/** A SKILL.md's front matter fields, and the text after it; undefined without front matter. */
export function skillFrontMatter(text: string): { fields: Map<string, string>; body: string; lines: string[] } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text);
  if (!match) return undefined;
  const lines = match[1].split(/\r?\n/u);
  const fields = new Map<string, string>();
  for (const line of lines) {
    const field = /^([A-Za-z][\w-]*):\s*(.*)$/u.exec(line);
    if (field) fields.set(field[1], field[2].trim().replace(/^(["'])(.*)\1$/u, "$2"));
  }
  return { fields, body: text.slice(match[0].length), lines };
}

/** The skill's text with its front matter naming it `name`; refuses a skill without a description. */
export function normalizeSkillText(name: string, text: string): string {
  const parsed = skillFrontMatter(text.replace(/\r\n/gu, "\n"));
  if (!parsed) throw new Error("SKILL.md 要以 --- 包起来的 name 和 description 开头");
  const description = parsed.fields.get("description")?.trim();
  if (!description) throw new Error("SKILL.md 的开头要写 description：这个技能做什么、什么时候用");
  const lines = parsed.lines.filter((line) => !/^name:/u.test(line));
  return `---\nname: ${name}\n${lines.join("\n")}\n---\n${parsed.body.replace(/^\n?/u, "\n")}`;
}

export class BotSkillStore {
  constructor(
    private readonly root: string,
    private readonly now: () => Date = () => new Date(),
    private readonly appVersion: string = bundledAppVersion,
  ) {}

  /** The Bot's skills folder; created when a skill is first saved. */
  folder(botId: string): string {
    return join(this.root, ...this.folderSegments(botId));
  }

  private folderSegments(botId: string): string[] {
    if (!SAFE_ID.test(botId) || botId === "." || botId === "..") throw new Error("无效的 Bot");
    return [botId, "skills"];
  }

  /** Existing paths only. The updater must never create a missing skill or follow a link. */
  existingSkillDirectory(botId: string, name: string): string {
    if (!isSkillName(name)) throw new Error("无效的技能名");
    return assertRealNoSymlinkPath(this.root, [...this.folderSegments(botId), name]);
  }

  skillDirectoryNames(botId: string): string[] {
    try {
      const folder = realDirectoryPath(this.root, this.folderSegments(botId));
      return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  view(botId: string): BotSkillsView {
    return { folder: this.folder(botId), skills: this.list(botId) };
  }

  /** Real folders right under skills/ (never links) holding a SKILL.md that declares a description, by name. */
  list(botId: string): BotSkillSummary[] {
    const folder = this.folder(botId);
    const skills: BotSkillSummary[] = [];
    for (const name of this.skillDirectoryNames(botId)) {
      if (name.startsWith(".")) continue;
      const path = join(folder, name, "SKILL.md");
      try {
        if (!lstatSync(join(folder, name)).isDirectory()) continue;
        const file = lstatSync(path);
        if (!file.isFile() || file.size > BOT_SKILL_MAX_BYTES) continue;
        const description = skillFrontMatter(readFileSync(path, "utf8"))?.fields.get("description")?.replace(/\s+/gu, " ").trim();
        if (description) skills.push({ name, description, path, updatedAt: file.mtime.toISOString() });
      } catch { /* an unreadable skill is not listed */ }
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
  }

  read(botId: string, name: unknown): { name: string; text: string; sha256: string } {
    if (!isSkillName(name)) throw new Error("无效的技能名");
    this.folder(botId);
    try {
      const path = join(this.existingSkillDirectory(botId, name), "SKILL.md");
      const { bytes } = readRegularFile(path);
      return { name, text: bytes.toString("utf8"), sha256: sha256Bytes(bytes) };
    } catch {
      throw new Error("这个技能已经不在了");
    }
  }

  /** Writes one skill, renaming its folder from `previousName` when given; its front matter names it. */
  save(botId: string, input: { name: unknown; text: unknown; previousName?: unknown; expectedSha256?: string }): BotSkillSummary {
    if (!isSkillName(input.name)) throw new Error("技能名只能用小写字母、数字和连字符，最多 64 个字符");
    const name = input.name;
    if (typeof input.text !== "string") throw new Error("无效的技能内容");
    const text = normalizeSkillText(input.name, input.text);
    if (Buffer.byteLength(text) > BOT_SKILL_MAX_BYTES) throw new Error(`SKILL.md 最多 ${BOT_SKILL_MAX_BYTES / 1024} KB`);
    if (holdsSecret(text)) throw new Error("技能里不能写密码、token、密钥等秘密");
    const existing = this.list(botId);
    const previous = input.previousName === undefined || input.previousName === name ? undefined : input.previousName;
    if (previous !== undefined && !isSkillName(previous)) throw new Error("无效的技能名");
    const folderSegments = this.folderSegments(botId);
    const checkVersion = (path: string): void => {
      if (input.expectedSha256 !== undefined &&
          (!lstatIfPresent(path) || sha256Bytes(readRegularFile(path).bytes) !== input.expectedSha256)) {
        throw new SkillVersionConflict();
      }
    };
    const originalName = previous ?? name;
    if (input.expectedSha256 !== undefined || previous !== undefined) {
      let source: string;
      try {
        source = this.existingSkillDirectory(botId, originalName);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (input.expectedSha256 !== undefined) throw new SkillVersionConflict();
        throw new Error("原来的技能已经不在了");
      }
      const sourcePath = join(source, "SKILL.md");
      checkVersion(sourcePath);
      if (!lstatIfPresent(sourcePath)) throw new Error("原来的技能已经不在了");
      if (previous !== undefined) {
        const parent = dirname(source);
        const target = join(parent, name);
        if (lstatIfPresent(target)) throw new Error(`已经有叫 ${name} 的技能了`);
        // Stage and fsync the new SKILL.md inside the source folder before renaming the folder,
        // so a write failure never leaves a half-renamed skill directory.
        const stagedName = `.SKILL.md.${randomUUID()}.tmp`;
        const stagedInSource = join(source, stagedName);
        const fd = openSync(stagedInSource, "wx", 0o600);
        try {
          try {
            writeFileSync(fd, text);
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          this.existingSkillDirectory(botId, previous);
          checkVersion(sourcePath);
          if (lstatIfPresent(target)) throw new Error(`已经有叫 ${name} 的技能了`);
          renameSync(source, target);
          fsyncDirectory(parent);
        } catch (error) {
          try { rmSync(stagedInSource, { force: true }); } catch { /* Preserve original error. */ }
          throw error;
        }
        const stagedInTarget = join(target, stagedName);
        const targetSkillPath = join(target, "SKILL.md");
        try {
          if (input.expectedSha256 !== undefined) {
            const displaced = join(target, `.SKILL.md.${randomUUID()}.prev`);
            renameSync(targetSkillPath, displaced);
            fsyncDirectory(target);
            let actualSha: string;
            try {
              actualSha = sha256Bytes(readRegularFile(displaced).bytes);
            } catch {
              restoreDisplacedSkill(displaced, targetSkillPath, target);
              throw new SkillVersionConflict();
            }
            if (actualSha !== input.expectedSha256) {
              restoreDisplacedSkill(displaced, targetSkillPath, target);
              throw new SkillVersionConflict();
            }
            try {
              linkSync(stagedInTarget, targetSkillPath);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "EEXIST") {
                try { rmSync(displaced, { force: true }); } catch { /* ignore */ }
                fsyncDirectory(target);
                throw new SkillVersionConflict();
              }
              restoreDisplacedSkill(displaced, targetSkillPath, target);
              throw error;
            }
            try { rmSync(stagedInTarget, { force: true }); } catch { /* ignore */ }
            fsyncDirectory(target);
            try { rmSync(displaced, { force: true }); fsyncDirectory(target); } catch { /* ignore */ }
          } else {
            renameSync(stagedInTarget, targetSkillPath);
            fsyncDirectory(target);
          }
        } catch (error) {
          try { rmSync(stagedInTarget, { force: true }); } catch { /* ignore */ }
          try {
            if (!lstatIfPresent(source)) {
              renameSync(target, source);
              fsyncDirectory(parent);
            }
          } catch { /* Best-effort rollback of directory rename. */ }
          throw error;
        }
        return this.list(botId).find((skill) => skill.name === name)!;
      }
    } else {
      if (existing.length >= BOT_SKILLS_MAX && !existing.some((skill) => skill.name === name)) {
        throw new Error(`一个 Bot 最多 ${BOT_SKILLS_MAX} 个技能`);
      }
      realDirectoryPath(this.root, [...folderSegments, name], true);
    }
    const path = join(this.existingSkillDirectory(botId, name), "SKILL.md");
    if (input.expectedSha256 !== undefined) {
      replaceSkillFileAtomically(path, text, input.expectedSha256, () => {
        this.existingSkillDirectory(botId, name);
        checkVersion(path);
      });
    } else {
      writeSkillFileAtomically(path, text, () => {
        this.existingSkillDirectory(botId, name);
        checkVersion(path);
      });
    }
    return this.list(botId).find((skill) => skill.name === name)!;
  }

  delete(botId: string, name: unknown): void {
    if (!isSkillName(name)) throw new Error("无效的技能名");
    try {
      const folder = realDirectoryPath(this.root, this.folderSegments(botId));
      rmSync(join(folder, name), { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  /** Copies template skills into the Bot's folder; a skill already there is left as it is. */
  installTemplateSkills(botId: string, names: readonly string[]): string[] {
    const installed: string[] = [];
    for (const name of names) {
      if (!isBotTemplateSkill(name)) continue;
      try {
        const directory = this.existingSkillDirectory(botId, name);
        if (lstatIfPresent(join(directory, "SKILL.md"))) continue;
        assertOptionalRegularFile(join(directory, SKILL_ORIGIN_FILE));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const writtenSha256 = sha256Text(normalizeSkillText(name, BOT_TEMPLATE_SKILL_TEXT[name]));
      this.save(botId, { name, text: BOT_TEMPLATE_SKILL_TEXT[name] });
      const directory = this.existingSkillDirectory(botId, name);
      const originPath = join(directory, SKILL_ORIGIN_FILE);
      const origin: BotSkillOrigin = {
        version: 1, source: "bot-template", skillId: name, appVersion: this.appVersion,
        writtenSha256, updatedAt: this.now().toISOString(),
      };
      writeSkillFileAtomically(originPath, JSON.stringify(origin), () => {
        this.existingSkillDirectory(botId, name);
        assertOptionalRegularFile(originPath);
        const skillPath = join(directory, "SKILL.md");
        if (!lstatIfPresent(skillPath) || sha256Bytes(readRegularFile(skillPath).bytes) !== writtenSha256) {
          throw new SkillVersionConflict();
        }
      });
      installed.push(name);
    }
    return installed;
  }

  /** The skills a template comes with, or those of them the user kept. */
  templateSkills(templateId: string | undefined, kept?: readonly string[]): string[] {
    const template = botTemplate(templateId);
    if (!template) return [];
    return template.skills.filter((skill) => kept === undefined || kept.includes(skill));
  }

  /**
   * What the Agent a Bot drives is told about the Bot's skills, once per session: an index with each
   * SKILL.md's path when the Agent runs on this Mac, the skills' text when it runs elsewhere. Empty
   * when the Bot has none.
   */
  agentNote(botId: string, botName: string, where: "local" | "remote"): string {
    const skills = this.list(botId);
    if (skills.length === 0) return "";
    const head = `\n\nBot“${botName}”有自己的技能（SKILL.md，和 Claude Code、Codex 的技能是同一种格式）。它们不是你自己加载的技能；任务用得上某个时，先照它做：`;
    if (where === "local") {
      return `${head}\n${skills.map((skill) => `- ${skill.name}：${skill.description} → 先读 ${skill.path}`).join("\n")}`;
    }
    let room = SKILLS_INLINE_BUDGET;
    const parts: string[] = [];
    const left: string[] = [];
    for (const skill of skills) {
      let body = "";
      try {
        body = skillFrontMatter(this.read(botId, skill.name).text)?.body.trim() ?? "";
      } catch { /* gone since the listing */ }
      const part = `### ${skill.name}\n${skill.description}\n\n${body}`;
      if (part.length > room) { left.push(`${skill.name}（${skill.description}）`); continue; }
      parts.push(part);
      room -= part.length;
    }
    return `${head}\n\n${parts.join("\n\n")}${left.length ? `\n\n（篇幅所限没有附上全文的技能：${left.join("；")}）` : ""}`;
  }
}
