// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/main/bots/sharing/bot-package-archive.ts, bot-package-transport.ts and
// src/shared/bots/bot-package.ts: a package is a transport manifest naming and hashing every file,
// then bot.json, then the files. Only the parts a package may hold are placed; reading checks the
// inventory, every hash and that bot.json declares exactly the parts the archive carries.
import { createHash } from "node:crypto";
import * as z from "zod";
import { isBotAnimal } from "../../../shared/bot-animals";
import { reasoningEfforts } from "../../../shared/bot-contracts";
import { isAgentBackendId } from "../../../shared/execution-contracts";
import {
  BOT_PACKAGE_AVATAR_PATHS,
  BOT_PACKAGE_MANIFEST_PATH,
  BOT_PACKAGE_MAX_BYTES,
  BOT_PACKAGE_NOTE_MAX,
  BOT_PACKAGE_PURPOSE_MAX,
  BOT_PACKAGE_SCHEMA_VERSION,
  BOT_PACKAGE_SHARED_BY_MAX,
  BOT_PACKAGE_SOUL_PATH,
  BOT_PACKAGE_TRANSPORT_PATH,
  type BotPackageRole,
  type BotPackageV1,
} from "../../../shared/bot-package";
import { BOT_SKILL_MAX_BYTES, BOT_SKILLS_MAX, BOT_SOUL_MAX } from "../../../shared/bot-core-contracts";
import { isSkillName } from "../bot-skills";
import { readTarGzip, writeTarGzip, type TarEntry } from "./bot-package-tar";

const MEMORY_PATH = /^memory\/(notebook|topic-[1-9][0-9]{0,2})\.md$/u;
const SKILL_PATH = /^skills\/([^/]+)\/SKILL\.md$/u;
const AVATAR_MAX_BYTES = 512 * 1024;
const MEMORY_FILE_MAX_BYTES = 256 * 1024;

/** What one package path is; null for any path a package may not hold. */
export function botPackagePartOf(path: string): { role: BotPackageRole; name?: string } | null {
  if (path === BOT_PACKAGE_MANIFEST_PATH) return { role: "manifest" };
  if (path === BOT_PACKAGE_SOUL_PATH) return { role: "soul" };
  if ((BOT_PACKAGE_AVATAR_PATHS as readonly string[]).includes(path)) return { role: "avatar" };
  if (MEMORY_PATH.test(path)) return { role: "memory" };
  const skill = SKILL_PATH.exec(path);
  if (skill && isSkillName(skill[1])) return { role: "skill", name: skill[1] };
  return null;
}

function maxBytesOf(role: BotPackageRole): number {
  return role === "avatar" ? AVATAR_MAX_BYTES : role === "skill" ? BOT_SKILL_MAX_BYTES : role === "memory" ? MEMORY_FILE_MAX_BYTES : role === "soul" ? BOT_SOUL_MAX * 4 : 256 * 1024;
}

const Color = z.string().regex(/^[a-z0-9-]{1,40}$/u).optional();
const Line = (max: number) => z.string().max(max).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value), "no control characters");

export const BotPackageV1Schema = z.object({
  schemaVersion: z.literal(BOT_PACKAGE_SCHEMA_VERSION),
  name: Line(80).refine((value) => value.trim().length > 0),
  purpose: Line(BOT_PACKAGE_PURPOSE_MAX),
  avatar: z.union([
    z.object({ animal: z.string().refine(isBotAnimal), color: Color }),
    z.object({ emoji: Line(40).refine((value) => value.trim().length > 0), color: Color }),
    z.object({ symbol: z.string().regex(/^[a-z0-9-]{1,40}$/u), color: Color }),
    z.object({ monogram: z.literal(true), color: Color }),
    z.object({ image: z.enum(BOT_PACKAGE_AVATAR_PATHS) }),
  ]).optional(),
  agentHint: z.string().refine(isAgentBackendId).optional(),
  model: Line(200).optional(),
  reasoningEffort: z.enum(reasoningEfforts as unknown as [string, ...string[]]).optional(),
  templateId: z.string().regex(/^[a-z0-9-]{1,64}$/u).optional(),
  skills: z.array(z.object({ name: z.string().refine(isSkillName) })).max(BOT_SKILLS_MAX),
  memory: z.array(z.object({ topic: Line(40), path: z.string().regex(MEMORY_PATH) })).max(100),
  schedules: z.array(z.object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u),
    name: Line(200).refine((value) => value.trim().length > 0),
    prompt: z.string().min(1).max(20_000),
    kind: z.enum(["daily", "interval"]),
    localTime: z.string().regex(/^\d{2}:\d{2}$/u).optional(),
    timeZone: z.string().regex(/^[A-Za-z0-9_+\-/]{1,64}$/u).optional(),
    intervalMinutes: z.number().int().min(1).max(7 * 24 * 60).optional(),
  })).max(32),
  hosts: z.array(z.object({
    name: Line(120),
    address: z.string().regex(/^[A-Za-z0-9._:%[\]-]{1,253}$/u),
    username: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/u),
    port: z.number().int().min(1).max(65_535),
  })).max(50).optional(),
  sharedBy: Line(BOT_PACKAGE_SHARED_BY_MAX).optional(),
  setupNote: z.string().max(BOT_PACKAGE_NOTE_MAX).optional(),
  exportedAt: z.string().max(40),
});

/** Keys of `input` the parse dropped, as dotted paths (`schedules.0.enabled`). */
function droppedKeys(input: unknown, parsed: unknown, path: string[] = []): string[] {
  if (Array.isArray(input) && Array.isArray(parsed)) return input.flatMap((entry, index) => droppedKeys(entry, parsed[index], [...path, String(index)]));
  if (!input || typeof input !== "object" || !parsed || typeof parsed !== "object") return [];
  const kept = new Map(Object.entries(parsed));
  return Object.entries(input).flatMap(([key, value]) => kept.has(key) ? droppedKeys(value, kept.get(key), [...path, key]) : [[...path, key].join(".")]);
}

export const BOT_PACKAGE_NEWER_ERROR = "bot-package-newer-schema";

/** A strict parse that strips unknown keys and lists them; a newer schema is refused. */
export function parseBotPackage(value: unknown): { bot: BotPackageV1; droppedKeys: string[] } {
  const schemaVersion = value && typeof value === "object" && "schemaVersion" in value ? (value as { schemaVersion: unknown }).schemaVersion : null;
  if (typeof schemaVersion === "number" && schemaVersion > BOT_PACKAGE_SCHEMA_VERSION) throw new Error(BOT_PACKAGE_NEWER_ERROR);
  const parsed = BotPackageV1Schema.safeParse(value);
  if (!parsed.success) throw new Error("bot-package-invalid");
  const bot = parsed.data as BotPackageV1;
  const names = [...bot.skills.map((skill) => `skill:${skill.name}`), ...bot.memory.map((note) => `memory:${note.path}`), ...bot.memory.map((note) => `topic:${note.topic}`), ...bot.schedules.map((entry) => `schedule:${entry.id}`)];
  if (new Set(names).size !== names.length) throw new Error("bot-package-duplicate-part");
  return { bot, droppedKeys: droppedKeys(value, parsed.data) };
}

const TransportSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("moshi-bot"),
  name: z.string().max(80),
  createdAt: z.string().max(40),
  files: z.array(z.object({ path: z.string().max(100), size: z.number().int().min(0), sha256: z.string().regex(/^[0-9a-f]{64}$/u) })).max(200),
  digest: z.string().regex(/^[0-9a-f]{64}$/u),
});
export type BotTransportManifest = z.infer<typeof TransportSchema>;

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** One digest over the inventory, in its order: what the package is. */
export function packageDigest(files: ReadonlyArray<{ path: string; sha256: string }>): string {
  return sha256(Buffer.from(files.map((file) => `${file.path}\0${file.sha256}\n`).join(""), "utf8"));
}

const compareCodeUnits = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;

/** bot.json must declare exactly the parts the archive carries. */
function requireDeclaredParts(bot: BotPackageV1, paths: readonly string[]): void {
  const declared = new Set([
    BOT_PACKAGE_MANIFEST_PATH, BOT_PACKAGE_SOUL_PATH,
    ...bot.skills.map((skill) => `skills/${skill.name}/SKILL.md`),
    ...bot.memory.map((note) => note.path),
    ...(bot.avatar && "image" in bot.avatar ? [bot.avatar.image] : []),
  ]);
  if (declared.size !== paths.length || paths.some((path) => !declared.has(path))) throw new Error("bot-package-undeclared-part");
}

export interface PackageFile { path: string; bytes: Buffer }

export interface ReadBotPackage {
  transport: BotTransportManifest;
  bot: BotPackageV1;
  droppedKeys: string[];
  /** Every file but the transport manifest, by path. */
  files: Map<string, Buffer>;
}

/** Packs bot.json and the files (soul, skills, memory, picture) behind a transport manifest, then reads the bytes back the way a recipient does. */
export function writeBotPackage(input: { bot: BotPackageV1; files: readonly PackageFile[]; createdAt: string }): Buffer {
  const manifest = Buffer.from(`${JSON.stringify(input.bot, null, 2)}\n`, "utf8");
  const files = [{ path: BOT_PACKAGE_MANIFEST_PATH, bytes: manifest }, ...input.files]
    .sort((left, right) => compareCodeUnits(left.path, right.path));
  for (const file of files) {
    const part = botPackagePartOf(file.path);
    if (!part) throw new Error("bot-package-path-not-allowed");
    if (file.bytes.length > maxBytesOf(part.role)) throw new Error("bot-package-file-too-large");
  }
  const inventory = files.map((file) => ({ path: file.path, size: file.bytes.length, sha256: sha256(file.bytes) }));
  const transport: BotTransportManifest = {
    schemaVersion: 1, kind: "moshi-bot", name: input.bot.name, createdAt: input.createdAt,
    files: inventory, digest: packageDigest(inventory),
  };
  const entries: TarEntry[] = [
    { path: BOT_PACKAGE_TRANSPORT_PATH, bytes: Buffer.from(JSON.stringify(transport), "utf8") },
    ...files,
  ];
  const mtime = Math.max(0, Math.floor(Date.parse(input.createdAt) / 1000) || 0);
  const archive = writeTarGzip(entries, mtime);
  if (archive.length > BOT_PACKAGE_MAX_BYTES) throw new Error("bot-package-too-large");
  readBotPackage(archive);
  return archive;
}

/** Reads a package: the inventory first, then exactly its files in its order, each with its size and hash. */
export function readBotPackage(archive: Uint8Array): ReadBotPackage {
  if (archive.length > BOT_PACKAGE_MAX_BYTES) throw new Error("bot-package-too-large");
  const entries = readTarGzip(archive, BOT_PACKAGE_MAX_BYTES);
  const [first, ...rest] = entries;
  if (!first || first.path !== BOT_PACKAGE_TRANSPORT_PATH) throw new Error("bot-package-invalid");
  let transport: BotTransportManifest;
  try {
    const parsed = TransportSchema.safeParse(JSON.parse(first.bytes.toString("utf8")));
    if (!parsed.success) throw new Error("bad transport");
    transport = parsed.data;
  } catch {
    throw new Error("bot-package-invalid");
  }
  if (transport.files.length !== rest.length || packageDigest(transport.files) !== transport.digest) throw new Error("bot-package-identity-mismatch");
  const files = new Map<string, Buffer>();
  transport.files.forEach((expected, index) => {
    const entry = rest[index];
    const part = botPackagePartOf(entry.path);
    if (!part) throw new Error("bot-package-path-not-allowed");
    if (entry.path !== expected.path || entry.bytes.length !== expected.size || sha256(entry.bytes) !== expected.sha256) throw new Error("bot-package-identity-mismatch");
    if (entry.bytes.length > maxBytesOf(part.role)) throw new Error("bot-package-file-too-large");
    files.set(entry.path, entry.bytes);
  });
  const manifest = files.get(BOT_PACKAGE_MANIFEST_PATH);
  if (!manifest) throw new Error("bot-package-invalid");
  let value: unknown;
  try {
    value = JSON.parse(manifest.toString("utf8"));
  } catch {
    throw new Error("bot-package-invalid");
  }
  const { bot, droppedKeys: dropped } = parseBotPackage(value);
  if (bot.name !== transport.name) throw new Error("bot-package-identity-mismatch");
  requireDeclaredParts(bot, [...files.keys()]);
  files.delete(BOT_PACKAGE_MANIFEST_PATH);
  return { transport, bot, droppedKeys: dropped, files };
}

/** A package error in the user's words. */
export function packageErrorText(error: unknown): string {
  const code = error instanceof Error ? error.message : String(error);
  switch (code) {
    case BOT_PACKAGE_NEWER_ERROR: return "这个文件是新版 ELO 导出的，请先升级 ELO 再导入。";
    case "bot-package-too-large": return `文件太大了（最多 ${BOT_PACKAGE_MAX_BYTES / 1024 / 1024} MB）。`;
    case "bot-package-identity-mismatch": return "文件内容和它的清单对不上，可能已损坏或被改动过。";
    case "bot-package-undeclared-part":
    case "bot-package-path-not-allowed":
    case "bot-package-entry-not-file": return "文件里有 Bot 文件不该有的内容，没有导入。";
    case "bot-package-file-too-large": return "文件里有一部分超过了大小限制。";
    case "bot-package-duplicate-part": return "文件里有重复的部分。";
    case "bot-package-invalid": return "这不是有效的 Moshi Bot 文件。";
    default: return code;
  }
}
