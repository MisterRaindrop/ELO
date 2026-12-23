// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// A Bot's soul describes how it works and what it never does; its one-line role is stored separately.

/** A responsibility that was never written: the Bot takes any task. */
export const UNASSIGNED_RESPONSIBILITY = "等待你分配职责";

const STARTER_LINE = /^在这里写下.+是做什么的、怎么说话、绝不能做什么。$/u;

export function starterSoul(name: string): string {
  return `# ${name}\n\n在这里写下${name}是做什么的、怎么说话、绝不能做什么。\n`;
}

/** Its paragraphs, each on one line. */
function paragraphsOf(soul: string): string[] {
  return soul
    .replace(/\r\n/gu, "\n")
    .trim()
    .split(/\n\s*\n/u)
    .map((paragraph) => paragraph.replace(/\s*\n\s*/gu, " ").trim())
    .filter(Boolean);
}

/** The first paragraph that is not a heading or a list, or undefined while there is none or it is the starter line. */
export function soulDescription(soul: string): string | undefined {
  const paragraph = paragraphsOf(soul).find((entry) => !entry.startsWith("#") && !/^[-*]\s/u.test(entry));
  return paragraph && !STARTER_LINE.test(paragraph) ? paragraph : undefined;
}

/** The soul a Bot had before souls existed: its responsibility, word for word, unless it was never written. */
export function soulFromResponsibility(responsibility: string): string {
  const text = responsibility.trim();
  return text === UNASSIGNED_RESPONSIBILITY ? "" : responsibility;
}

/** What a new Bot's soul is drafted from. */
export interface SoulSeed {
  /** One sentence: what the Bot is for. */
  purpose: string;
  watches?: string;
  does?: string;
  reports?: string;
  /** The template's name as the user saw it. */
  template?: string;
}

const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** The soul for a Bot made from a seed: how it works and its limits; the role stays in purpose. */
export function proposalSoul(name: string, seed: SoulSeed): string {
  const how = [
    seed.watches?.trim() ? `- 关注：${oneLine(seed.watches)}` : undefined,
    seed.does?.trim() ? `- 做什么：${oneLine(seed.does)}` : undefined,
    seed.reports?.trim() ? `- 汇报：${oneLine(seed.reports)}` : undefined,
    seed.template?.trim() ? `- 从模板“${oneLine(seed.template)}”开始。` : undefined,
  ].filter((line): line is string => line !== undefined);
  return `${[
    `# ${oneLine(name)}`,
    ...(how.length ? [`## 我怎么做事\n\n${how.join("\n")}`] : []),
    "## 绝不\n\n- 用户说可以之前，不改动任何东西（评论、标签、PR、推送、发布）。先只读和汇报。\n- 不记、不转述密码、token、密钥等秘密。",
  ].join("\n\n")}\n`;
}

/**
 * The old generated format: heading, a standalone role paragraph, then Moshi's work/limits section.
 * No fuzzy matching, no searching the rest of the document. Preserve every other byte, including CRLF.
 * A renamed heading, multiline role, list, code block or free-form document is too uncertain to change.
 */
export function withoutInsertedRole(soul: string, name: string, responsibility: string): string {
  const role = responsibility.trim();
  if (!role || /[\r\n]/u.test(role)) return soul;
  const lines: string[] = soul.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  if (lines.length < 5 || lines[0].trim() !== `# ${name.trim()}` || lines[1].trim() || lines[2].trim() !== role || lines[3].trim()) return soul;
  if (!["## 我怎么做事", "## 绝不", "## How I work", "## Never"].includes(lines[4].trim())) return soul;
  return [...lines.slice(0, 2), ...lines.slice(4)].join("");
}
