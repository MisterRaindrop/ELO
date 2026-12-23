// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/main/bots/bot-import-sources.ts and the orca-cli `bot-import` reference: which Bots
// OpenClaw and Hermes keep on this Mac, and what of one Moshi brings over. Orca's new Bot reads the old
// one's files itself in its first turn; Moshi reads them here instead, so the user sees every word
// before anything is saved. Only plain documents named below are opened (soul, identity, memory,
// skills); config, keys, sessions and databases never are.
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { BOT_MEMORY_ENTRY_MAX } from "../../../shared/bot-contracts";
import { BOT_SKILL_MAX_BYTES, BOT_SKILLS_MAX, BOT_SOUL_MAX } from "../../../shared/bot-core-contracts";
import type { BotImportApp, BotImportCandidate, BotImportSource } from "../../../shared/bot-package";
import { redactBotText, secretLines, withoutHiddenCharacters } from "../../../shared/bot-text-scan";
import { BOT_MEMORY_MAX_ENTRIES, holdsSecret } from "../BotMemory";
import { isSkillName } from "../bot-skills";
import { skillForPackage } from "./bot-package-content";
import type { ImportDraft } from "./bot-package-import";

export interface BotImportSourcesEnv {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
}

const MAX_BOTS_PER_APP = 24;
/** The most one document may weigh before it is left out. */
const DOCUMENT_MAX_BYTES = 256 * 1024;
const MEMORY_LINES_PER_FILE = 120;

/** A folder (never a link to one). */
function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Anything at the path, a link included (its target is never followed). */
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function childFolders(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

function tilde(path: string, home: string): string {
  return path === home ? "~" : path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length).split(sep).join("/")}` : path;
}

/** "research-desk" → "Research desk". */
export function botNameFromId(id: string): string {
  const words = id.replace(/[_-]+/gu, " ").trim();
  return words ? (words[0]?.toUpperCase() ?? "") + words.slice(1) : id;
}

/**
 * A document inside `folder`, as UTF-8 text with LF line ends; undefined when it isn't there, is a
 * link, lies outside the folder once links are resolved, is too large, or isn't plain text.
 */
export function readDocument(folder: string, path: string): string | undefined {
  const target = join(folder, path);
  try {
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.size > DOCUMENT_MAX_BYTES) return undefined;
    const root = realpathSync(folder);
    const real = realpathSync(target);
    const inside = relative(root, real);
    if (!inside || inside.startsWith("..") || inside.startsWith(sep)) return undefined;
    const bytes = readFileSync(real);
    if (bytes.includes(0)) return undefined;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n?/gu, "\n");
  } catch {
    return undefined;
  }
}

/** The name OpenClaw's IDENTITY.md gives the agent ("- **Name:** Molty"), if it has one. */
export function identityName(text: string | undefined): string | undefined {
  const match = text?.match(/^[\s*-]*\**name\**\s*:\s*\**\s*(.+?)\s*$/imu);
  const name = match?.[1]?.replace(/\*+$/u, "").trim();
  return name && name.length <= 80 && !name.startsWith("(") ? name : undefined;
}

function openClawRoot(input: BotImportSourcesEnv): string | undefined {
  // Earlier names of the same app; the first that exists is the one in use.
  const roots = [input.env.OPENCLAW_STATE_DIR, ...[".openclaw", ".clawdbot", ".moltbot"].map((name) => join(input.home, name))].filter((path): path is string => Boolean(path));
  return roots.find(isDirectory);
}

function openClaw(input: BotImportSourcesEnv): BotImportSource | null {
  const root = openClawRoot(input);
  if (!root) return null;
  const ids = childFolders(join(root, "agents"));
  const agents = ids.length ? ids : isDirectory(join(root, "workspace")) ? ["main"] : [];
  const bots: BotImportCandidate[] = [];
  for (const agent of agents.slice(0, MAX_BOTS_PER_APP)) {
    const places = [...(agent === "main" ? [join(root, "workspace")] : []), join(root, `workspace-${agent}`), join(root, "workspace", agent)];
    const workspace = places.find(isDirectory);
    // Without a workspace there is nothing Moshi can read.
    if (!workspace) continue;
    bots.push({ agent, name: identityName(readDocument(workspace, "IDENTITY.md")) ?? botNameFromId(agent), path: tilde(workspace, input.home), absolutePath: workspace });
  }
  return { app: "openclaw", home: tilde(root, input.home), bots };
}

function isHermesProfile(folder: string): boolean {
  return isFile(join(folder, "SOUL.md")) || isFile(join(folder, "config.yaml"));
}

function hermes(input: BotImportSourcesEnv): BotImportSource | null {
  // A HERMES_HOME that names a profile points two levels below the Hermes folder.
  const set = input.env.HERMES_HOME?.replace(/[\\/]profiles[\\/][^\\/]+[\\/]?$/u, "");
  const root = set || join(input.home, ".hermes");
  if (!isDirectory(root)) return null;
  const bots: BotImportCandidate[] = [];
  if (isHermesProfile(root)) bots.push({ agent: "default", name: "Hermes", path: tilde(root, input.home), absolutePath: root });
  for (const profile of childFolders(join(root, "profiles"))) {
    const folder = join(root, "profiles", profile);
    if (bots.length < MAX_BOTS_PER_APP && isHermesProfile(folder)) bots.push({ agent: profile, name: botNameFromId(profile), path: tilde(folder, input.home), absolutePath: folder });
  }
  return { app: "hermes", home: tilde(root, input.home), bots };
}

/** The apps found, each with its Bots, and the Moshi Bot an earlier import made from each. */
export function findBotImportSources(input: BotImportSourcesEnv, imported: ReadonlyArray<{ botId: string; name: string; source: string; place: string }>): BotImportSource[] {
  return [openClaw(input), hermes(input)]
    .filter((source): source is BotImportSource => source !== null)
    .map((source) => ({
      ...source,
      bots: source.bots.map((candidate) => {
        const earlier = imported.find((entry) => entry.source === source.app && entry.place === candidate.path);
        return earlier ? { ...candidate, importedAs: { botId: earlier.botId, name: earlier.name } } : candidate;
      }),
    }));
}

/** Text that may come over: hidden characters blanked, each line that looks like a secret left out. */
export function untrustedText(text: string): { text: string; leftOut: number } {
  return redactBotText(withoutHiddenCharacters(text), holdsSecret);
}

/**
 * The entries of a memory file: Hermes separates them with a line holding only `§`; otherwise each
 * bullet or paragraph line is one. Headings and blank lines aren't entries. Secrets are found in the
 * whole document first, so a key block spread over several lines or entries (BEGIN, its body, END)
 * is left out whole; an entry with any such line is left out and counted.
 */
export function memoryEntries(text: string): { lines: string[]; leftOut: number } {
  const cleaned = withoutHiddenCharacters(text.replace(/\r\n?/gu, "\n"));
  const secretAt = new Set(secretLines(cleaned, holdsSecret));
  const separated = /^\s*§\s*$/mu.test(cleaned);
  // Each entry with whether any of its lines holds a secret.
  const chunks: Array<{ text: string; secret: boolean }> = [];
  let current: { lines: string[]; secret: boolean } = { lines: [], secret: false };
  cleaned.split("\n").forEach((line, index) => {
    if (separated && /^\s*§\s*$/u.test(line)) {
      chunks.push({ text: current.lines.join("\n"), secret: current.secret });
      current = { lines: [], secret: false };
      return;
    }
    if (!separated) { chunks.push({ text: line, secret: secretAt.has(index + 1) }); return; }
    current.lines.push(line);
    current.secret ||= secretAt.has(index + 1);
  });
  if (separated) chunks.push({ text: current.lines.join("\n"), secret: current.secret });
  let leftOut = 0;
  const lines: string[] = [];
  for (const chunk of chunks) {
    const line = chunk.text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "").replace(/\s+/gu, " ").trim();
    if (!line || /^#{1,6}\s/u.test(chunk.text.trim()) || line === "---") continue;
    if (chunk.secret || redactBotText(line, holdsSecret).leftOut) { leftOut += 1; continue; }
    lines.push(line.length > BOT_MEMORY_ENTRY_MAX ? `${line.slice(0, BOT_MEMORY_ENTRY_MAX - 1)}…` : line);
  }
  return { lines, leftOut };
}

/** A skill folder's name as Moshi accepts one, or undefined when it can't be made one. */
export function importedSkillName(folder: string): string | undefined {
  if (isSkillName(folder as unknown)) return folder;
  const slug = folder.toLowerCase().replace(/[^a-z0-9-]+/gu, "-").replace(/-+/gu, "-").replace(/^-|-$/gu, "").slice(0, 64).replace(/-$/u, "");
  return isSkillName(slug) ? slug : undefined;
}

/** One skill's SKILL.md as it would come over, or why it can't. */
export function importedSkill(name: string, text: string | undefined): ImportDraft["skills"][number] {
  if (text === undefined) return { name, description: "", text: "", refused: "SKILL.md 读不出来（太大、不是文字或是链接）" };
  if (Buffer.byteLength(text) > BOT_SKILL_MAX_BYTES) return { name, description: "", text: "", refused: `SKILL.md 超过 ${BOT_SKILL_MAX_BYTES / 1024} KB` };
  const safe = untrustedText(text);
  const projected = skillForPackage(safe.text, name);
  if (!projected) return { name, description: "", text: safe.text, refused: "开头没有 description，Agent 不知道什么时候用它" };
  return { name, description: projected.description, text: projected.text, ...(safe.leftOut ? { leftOut: safe.leftOut } : {}), ...(projected.dropped.length ? { dropped: projected.dropped } : {}) };
}

/** Skill folders: `skills/<name>/SKILL.md`, and Hermes' `skills/<category>/<name>/SKILL.md`; dot folders and bundled ones skipped. */
function skillFolders(folder: string, nested: boolean): Array<{ folder: string; path: string }> {
  const root = join(folder, "skills");
  if (!isDirectory(root)) return [];
  const bundled = new Set((readDocument(root, ".bundled_manifest") ?? "").split("\n").map((line) => line.split(":")[0]?.trim()).filter(Boolean));
  const found: Array<{ folder: string; path: string }> = [];
  for (const name of childFolders(root)) {
    if (bundled.has(name)) continue;
    // A SKILL.md that is a link is listed, and refused when read.
    if (exists(join(root, name, "SKILL.md"))) found.push({ folder: name, path: `skills/${name}/SKILL.md` });
    else if (nested) {
      for (const inner of childFolders(join(root, name))) {
        if (!bundled.has(inner) && exists(join(root, name, inner, "SKILL.md"))) found.push({ folder: inner, path: `skills/${name}/${inner}/SKILL.md` });
      }
    }
  }
  return found;
}

/** Documents Moshi reads in another app's Bot folder, by app; each is optional. */
const LAYOUT: Record<BotImportApp | "folder", { soul: string[]; identity?: string; memory: string[]; user: string[]; nestedSkills: boolean; leftBehind: string[] }> = {
  openclaw: { soul: ["SOUL.md"], identity: "IDENTITY.md", memory: ["MEMORY.md"], user: ["USER.md"], nestedSkills: false, leftBehind: ["AGENTS.md", "HEARTBEAT.md", "TOOLS.md"] },
  hermes: { soul: ["SOUL.md"], memory: ["memories/MEMORY.md"], user: ["memories/USER.md"], nestedSkills: true, leftBehind: [] },
  folder: { soul: ["SOUL.md", "soul.md", "persona.md"], identity: "IDENTITY.md", memory: ["MEMORY.md", "memories/MEMORY.md", "memory.md"], user: ["USER.md", "memories/USER.md"], nestedSkills: true, leftBehind: ["AGENTS.md", "HEARTBEAT.md"] },
};

const APP_LABEL: Record<BotImportApp | "folder", string> = { openclaw: "OpenClaw", hermes: "Hermes", folder: "导出" };
/** Always left behind, whatever the app: what Orca's import reference also never brings. */
const NEVER = "密钥、令牌和登录信息（.env、auth、config.yaml、openclaw.json）、聊天记录、数据库、渠道（Telegram、Slack 等）和自动任务";

/** What Moshi brings over from another app's Bot folder (or an export folder), read only through the documents named in LAYOUT. */
export function readOtherAppBot(app: BotImportApp | "folder", folder: string, fallbackName: string): Omit<ImportDraft, "origin"> {
  const layout = LAYOUT[app];
  const notIncluded = [NEVER];
  const first = (paths: string[]): string | undefined => paths.map((path) => readDocument(folder, path)).find((text) => text !== undefined);

  const soulRaw = first(layout.soul) ?? (layout.identity ? readDocument(folder, layout.identity) : undefined);
  const soul = soulRaw === undefined ? null : untrustedText(soulRaw.slice(0, BOT_SOUL_MAX));
  if (soul?.leftOut) notIncluded.push(`灵魂里 ${soul.leftOut} 行看起来含有密钥，没有带过来`);
  if (soulRaw && soulRaw.length > BOT_SOUL_MAX) notIncluded.push(`灵魂超过 ${BOT_SOUL_MAX} 个字符的部分`);
  const name = (layout.identity ? identityName(readDocument(folder, layout.identity)) : undefined) ?? fallbackName;

  const memory: ImportDraft["memory"] = [];
  let room = BOT_MEMORY_MAX_ENTRIES;
  const addMemory = (topic: string, text: string | undefined): void => {
    if (text === undefined) return;
    const { lines, leftOut } = memoryEntries(text);
    if (leftOut) notIncluded.push(`${topic} 里 ${leftOut} 条看起来含有密钥，没有带过来`);
    const kept = lines.slice(0, Math.min(MEMORY_LINES_PER_FILE, room));
    if (kept.length < lines.length) notIncluded.push(`${topic} 里超出的 ${lines.length - kept.length} 条（一个 Bot 最多 ${BOT_MEMORY_MAX_ENTRIES} 条记忆）`);
    room -= kept.length;
    if (kept.length) memory.push({ topic, lines: kept });
  };
  addMemory(`${APP_LABEL[app]} 记忆`, first(layout.memory));
  addMemory("关于用户", first(layout.user));

  const skills: ImportDraft["skills"] = [];
  const names = new Set<string>();
  for (const found of skillFolders(folder, layout.nestedSkills)) {
    const skillName = importedSkillName(found.folder);
    if (!skillName) { notIncluded.push(`技能 ${found.folder}（名字只能用小写字母、数字和连字符）`); continue; }
    if (names.has(skillName)) { notIncluded.push(`技能 ${found.folder}（和另一个技能同名）`); continue; }
    if (skills.length >= BOT_SKILLS_MAX) { notIncluded.push(`技能 ${found.folder}（一个 Bot 最多 ${BOT_SKILLS_MAX} 个技能）`); continue; }
    names.add(skillName);
    skills.push(importedSkill(skillName, readDocument(folder, found.path)));
  }
  const present = layout.leftBehind.filter((path) => isFile(join(folder, path)));
  if (present.length) notIncluded.push(`${present.join("、")} 留在原处`);
  if (app === "openclaw" && isDirectory(join(folder, "memory"))) notIncluded.push("memory/ 里的每日笔记留在原处");

  return {
    name: name.replace(/\s+/gu, " ").trim().slice(0, 80) || fallbackName,
    purpose: "",
    soul,
    skills,
    memory,
    schedules: [],
    settings: {},
    hosts: [],
    notIncluded,
    flags: [],
  };
}
