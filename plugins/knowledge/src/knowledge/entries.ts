// Knowledge entries as Markdown files with a small front matter, and the helpers that build their
// paths. Front matter values are written as JSON (a subset of YAML flow syntax), so any YAML reader
// and our own parser agree on them.

import { createHash } from "node:crypto";

export type EntryKind = "experience" | "skill" | "report";

export interface KnowledgeEntry {
  /** Repo-relative path without `.md` (for skills: `skills/<name>`), stable for the entry's life. */
  id: string;
  kind: EntryKind;
  /** Repo-relative path of the Markdown file. */
  path: string;
  title: string;
  tags: string[];
  keywords?: string[];
  hosts: string[];
  project?: string;
  created: number;
  updated: number;
  sources: string[];
  status: string;
  /** Skills only: the directory name and the one-line description agents see. */
  name?: string;
  description?: string;
  /** Skills found by `skills.discover`: the command-sequence signature, to avoid proposing it twice. */
  signature?: string;
  /** Recorded proposer provenance (e.g. `remote:<hostId>` for remote-submitted drafts). */
  proposedBy?: string;
  /** Reports only: the time range covered. */
  from?: number;
  to?: number;
  body: string;
}

export const KIND_LABEL: Record<EntryKind, string> = { experience: "Lesson", skill: "Skill", report: "Work report" };

const FRONT_MATTER_ORDER = [
  "id", "name", "description", "title", "kind", "tags", "keywords", "hosts", "project", "created", "updated",
  "from", "to", "sources", "signature", "proposedBy", "status",
] as const;

export function parseFrontMatter(text: string): { meta: Record<string, unknown>; body: string } {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return { meta: {}, body: normalized };
  const close = /\n---(?=\n|$)/g;
  close.lastIndex = 3;
  const delimiter = close.exec(normalized);
  if (!delimiter) return { meta: {}, body: normalized };
  const end = delimiter.index;
  const header = normalized.slice(4, end);
  let body = normalized.slice(end + 4);
  if (body.startsWith("\n")) body = body.slice(1);
  const meta: Record<string, unknown> = {};
  let listKey: string | undefined;
  for (const line of header.split("\n")) {
    const item = /^\s*-\s+(.+)$/.exec(line);
    if (item && listKey) {
      const list = (meta[listKey] ||= []) as string[];
      const value = parseFrontMatterValue(item[1].trim());
      list.push(typeof value === "string" ? value : item[1].trim());
      continue;
    }
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const match = /^([A-Za-z_][\w-]*):\s?(.*)$/.exec(line);
    listKey = undefined;
    if (!match) continue;
    const raw = match[2].trim();
    if (!raw) listKey = match[1];
    if (match[1] !== "__proto__") meta[match[1]] = parseFrontMatterValue(raw);
    else listKey = undefined;
  }
  meta.keywords ??= [];
  return { meta, body };
}

function parseFrontMatterValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw.replace(/^['"]|['"]$/g, "");
  }
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString();
}

function parseTime(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string" && value) return value.split(",").map((item) => item.trim()).filter(Boolean);
  return [];
}

export function serializeEntry(entry: KnowledgeEntry): string {
  const meta: Record<string, unknown> = {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    title: entry.title,
    kind: entry.kind,
    tags: entry.tags,
    keywords: entry.keywords?.length ? entry.keywords : undefined,
    hosts: entry.hosts,
    project: entry.project,
    created: isoDate(entry.created),
    updated: isoDate(entry.updated),
    from: entry.from === undefined ? undefined : isoDate(entry.from),
    to: entry.to === undefined ? undefined : isoDate(entry.to),
    sources: entry.sources,
    signature: entry.signature,
    proposedBy: entry.proposedBy,
    status: entry.status,
  };
  const lines = ["---"];
  for (const key of FRONT_MATTER_ORDER) {
    const value = meta[key];
    if (value === undefined) continue;
    lines.push(`${key}: ${JSON.stringify(value)}`);
  }
  lines.push("---", "");
  const body = entry.body.replace(/\r\n/g, "\n").trimEnd();
  return `${lines.join("\n")}${body}\n`;
}

export function entryFromFile(path: string, text: string): KnowledgeEntry | undefined {
  const kind: EntryKind | undefined = path.startsWith("experience/")
    ? "experience"
    : path.startsWith("skills/")
      ? "skill"
      : path.startsWith("reports/")
        ? "report"
        : undefined;
  if (!kind) return undefined;
  const { meta, body } = parseFrontMatter(text);
  const id = kind === "skill" ? path.replace(/\/SKILL\.md$/, "") : path.replace(/\.md$/, "");
  const created = parseTime(meta.created) ?? 0;
  const title = typeof meta.title === "string" && meta.title
    ? meta.title
    : typeof meta.description === "string" && meta.description
      ? meta.description
      : id.split("/").pop() ?? id;
  return {
    id,
    kind,
    path,
    title,
    tags: stringList(meta.tags),
    keywords: stringList(meta.keywords),
    hosts: stringList(meta.hosts),
    project: typeof meta.project === "string" && meta.project ? meta.project : undefined,
    created,
    updated: parseTime(meta.updated) ?? created,
    sources: stringList(meta.sources),
    status: typeof meta.status === "string" ? meta.status : "active",
    name: typeof meta.name === "string" ? meta.name : undefined,
    description: typeof meta.description === "string" ? meta.description : undefined,
    signature: typeof meta.signature === "string" ? meta.signature : undefined,
    proposedBy: typeof meta.proposedBy === "string" && meta.proposedBy
      ? meta.proposedBy
      : typeof meta.proposed_by === "string" && meta.proposed_by
        ? meta.proposed_by
        : undefined,
    from: parseTime(meta.from),
    to: parseTime(meta.to),
    body,
  };
}

/** A path segment that is safe on every file system and never `.`/`..`; keeps CJK characters. */
export function slugify(text: string, maxLength = 60): string {
  const slug = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9㐀-鿿]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");
  return slug || `entry-${shortHash(text)}`;
}

export function shortHash(text: string, length = 8): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length);
}

/** The directory for a project's experience: the last two segments of a git remote key, or `general`. */
export function projectSegment(project: string | undefined): string {
  if (!project) return "general";
  const parts = project.replace(/\.git$/, "").split(/[\\/:]+/).filter(Boolean);
  const tail = parts.slice(-2).join("-");
  return slugify(tail || project, 60);
}

/** Checks an id coming from outside (MCP, panel) before it touches the file system. */
export function isSafeEntryId(id: string): boolean {
  if (typeof id !== "string" || id.length === 0 || id.length > 300) return false;
  if (!/^(experience|skills|reports)\//.test(id)) return false;
  if (/[\0-\x1f\\]/.test(id)) return false;
  return id.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !part.startsWith("."));
}

export function entryPathForId(id: string): string {
  return id.startsWith("skills/") ? `${id}/SKILL.md` : `${id}.md`;
}

export interface ExperienceDraft {
  title: string;
  problem: string;
  prerequisites: string[];
  steps: string[];
  pitfalls: string[];
  verify: string[];
  tags: string[];
  keywords?: string[];
}

function bulletList(items: string[], ordered = false): string {
  if (items.length === 0) return "(None)";
  return items.map((item, index) => `${ordered ? `${index + 1}.` : "-"} ${item.replace(/\n+/g, " ").trim()}`).join("\n");
}

/** The body of an experience entry, in the fixed section order. */
export function experienceBody(draft: ExperienceDraft): string {
  return [
    `# ${draft.title}`,
    "",
    "## Problem",
    "",
    draft.problem.trim() || "(None)",
    "",
    "## Prerequisites",
    "",
    bulletList(draft.prerequisites),
    "",
    "## Steps",
    "",
    bulletList(draft.steps, true),
    "",
    "## Pitfalls",
    "",
    bulletList(draft.pitfalls),
    "",
    "## Verification",
    "",
    bulletList(draft.verify),
    "",
  ].join("\n");
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asStringList(value: unknown, maxItems: number): string[] {
  if (!Array.isArray(value)) return typeof value === "string" && value.trim() ? [value.trim()] : [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .slice(0, maxItems)
    .map((item) => item.trim());
}

/** Validates the model's JSON for an experience; undefined when it is unusable. */
export function parseExperienceDraft(value: unknown): ExperienceDraft | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  // Keep every selected string intact until the service has masked it.
  const title = asString(record.title);
  const steps = asStringList(record.steps, 30);
  if (!title || steps.length === 0) return undefined;
  return {
    title,
    problem: asString(record.problem),
    prerequisites: asStringList(record.prerequisites, 20),
    steps,
    pitfalls: asStringList(record.pitfalls, 20),
    verify: asStringList(record.verify, 10),
    tags: Array.isArray(record.tags)
      ? record.tags.filter((tag): tag is string => typeof tag === "string")
      : typeof record.tags === "string" ? [record.tags] : [],
    keywords: Array.isArray(record.keywords)
      ? record.keywords.filter((keyword): keyword is string => typeof keyword === "string")
      : undefined,
  };
}

/** Pulls a JSON object out of a model answer that may carry a code fence or prose around it. */
export function parseModelJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const candidate = fenced ? fenced[1] : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}
