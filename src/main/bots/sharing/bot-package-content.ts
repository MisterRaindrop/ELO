// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/main/bots/sharing/bot-package-content.ts: the text a package carries, cut by one rule on
// both sides of a file. A SKILL.md keeps only its name and description in front (what an agent reads
// to pick it, which grants nothing); hidden characters are blanked; and the safety check reads exactly
// the bytes that are written.
import { BOT_MEMORY_ENTRY_MAX } from "../../../shared/bot-contracts";
import type { BotPackageV1, BotShareFlag } from "../../../shared/bot-package";
import { scanBotText, secretLines, withoutHiddenCharacters } from "../../../shared/bot-text-scan";
import { holdsSecret } from "../BotMemory";
import { skillFrontMatter } from "../bot-skills";

/** The description a front matter gives, a folded or literal block (`description: >`) read as one line. */
function descriptionOf(lines: readonly string[]): string | undefined {
  const index = lines.findIndex((line) => /^description:/u.test(line));
  if (index === -1) return undefined;
  const value = lines[index].replace(/^description:\s*/u, "").trim();
  if (/^[>|][+-]?$/u.test(value)) {
    const block: string[] = [];
    for (const line of lines.slice(index + 1)) {
      if (!/^\s+\S/u.test(line) && line.trim() !== "") break;
      block.push(line.trim());
    }
    return block.join(" ").trim() || undefined;
  }
  return value.replace(/^(["'])(.*)\1$/u, "$2").trim() || undefined;
}

/** A YAML scalar that reads back as `value`: plain when that is safe, else double-quoted. */
function yamlScalar(value: string): string {
  return /^[^\s"'#&*!|>%@`{}[\],?:-][^#"\\]*$/u.test(value) && !value.includes(": ") && !value.endsWith(":") ? value : JSON.stringify(value);
}

/**
 * A SKILL.md rebuilt from its front matter's `description` alone, named `name`: Claude Code's
 * `allowed-tools`, `hooks`, `model` and every other key stay behind and are listed as dropped. Null
 * without front matter or without a description: the skill can't be picked, so it isn't kept.
 */
export function skillForPackage(text: string, name: string): { text: string; description: string; dropped: string[] } | null {
  const parsed = skillFrontMatter(text.replace(/\r\n?/gu, "\n"));
  if (!parsed) return null;
  const description = descriptionOf(parsed.lines);
  if (!description) return null;
  const oneLine = withoutHiddenCharacters(description).replace(/\s+/gu, " ").trim().slice(0, 1_000);
  const dropped = [...parsed.fields.keys()].filter((key) => key !== "name" && key !== "description");
  const body = withoutHiddenCharacters(parsed.body).replace(/^\n?/u, "\n");
  return { text: `---\nname: ${name}\ndescription: ${yamlScalar(oneLine)}\n---\n${body}`, description: oneLine, dropped };
}

/** A memory topic's lines as the package writes them: a heading, then one `- line` each. */
export function memoryFileText(topic: string, lines: readonly string[]): string {
  return `# ${topic || "记事本"}\n\n${lines.map((line) => `- ${line.replace(/\s+/gu, " ").trim()}`).join("\n")}\n`;
}

/**
 * The lines of a memory file: each `- ` line, in order; everything else is not a line. Secrets are
 * found in the whole document first, so a key block spread over several bullets (BEGIN, its body,
 * END) is left out whole, like any line that holds a secret; `secret` counts those bullets. At most
 * `limit` of the rest are read, each cut to a memory entry's length; `total` counts every one.
 */
export function memoryFileLines(text: string, limit = Number.POSITIVE_INFINITY): { lines: string[]; total: number; cut: number; secret: number } {
  const document = withoutHiddenCharacters(text.replace(/\r\n?/gu, "\n"));
  const secretAt = new Set(secretLines(document, holdsSecret));
  const lines: string[] = [];
  let total = 0;
  let cut = 0;
  let secret = 0;
  document.split("\n").forEach((raw, index) => {
    if (!raw.startsWith("- ") || !raw.slice(2).trim()) return;
    if (secretAt.has(index + 1)) { secret += 1; return; }
    total += 1;
    if (lines.length >= limit) return;
    const line = raw.slice(2).replace(/\s+/gu, " ").trim();
    if (line.length > BOT_MEMORY_ENTRY_MAX) cut += 1;
    lines.push(line.length > BOT_MEMORY_ENTRY_MAX ? `${line.slice(0, BOT_MEMORY_ENTRY_MAX - 1)}…` : line);
  });
  return { lines, total, cut, secret };
}

/** bot.json's strings, each with its dotted path. */
function manifestStrings(value: unknown, path: string[] = []): Array<[string, string]> {
  if (typeof value === "string") return [[path.join("."), value]];
  if (Array.isArray(value)) return value.flatMap((entry, index) => manifestStrings(entry, [...path, String(index)]));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, entry]) => manifestStrings(entry, [...path, key]));
  return [];
}

/**
 * The safety check of a manifest and text files exactly as given, with the same detector an import
 * leaves lines out by (`scanBotText` with Moshi's own secret check): a `secret` flag on every line
 * that holds one, and on a whole text Moshi's check refuses across lines.
 */
export function scanBotPackage(bot: BotPackageV1, files: ReadonlyArray<{ path: string; text: string }>): BotShareFlag[] {
  const scan = (where: string, text: string): BotShareFlag[] => {
    const flags: BotShareFlag[] = scanBotText(text, holdsSecret).map(({ line, kind }) => ({ where, line, kind }));
    if (!flags.some((flag) => flag.kind === "secret") && holdsSecret(text)) flags.push({ where, line: null, kind: "secret" });
    return flags;
  };
  return [
    ...manifestStrings(bot).flatMap(([field, text]) => scan(`bot.json#${field}`, text)),
    ...files.flatMap((file) => scan(file.path, file.text)),
  ];
}
