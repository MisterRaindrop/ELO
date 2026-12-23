// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/main/bots/sharing/bot-package-export.ts and bot-share-available.ts: an export is one
// temporary candidate built from the owner's picks. The bytes are packed once, and the review shows
// exactly what they hold; saving writes those same bytes. Nothing reads the Bot again in between.
import { randomUUID } from "node:crypto";
import { botAnimalLabel } from "../../../shared/bot-animals";
import type { BotRecord } from "../../../shared/bot-contracts";
import { BOT_MEMORY_MAIN_TOPIC } from "../../../shared/bot-core-contracts";
import {
  BOT_PACKAGE_MANIFEST_PATH,
  BOT_PACKAGE_NOTE_MAX,
  BOT_PACKAGE_PURPOSE_MAX,
  BOT_PACKAGE_SCHEMA_VERSION,
  BOT_PACKAGE_SHARED_BY_MAX,
  BOT_PACKAGE_SOUL_PATH,
  botPackageFileName,
  type BotExportOptions,
  type BotExportReview,
  type BotExportSelection,
  type BotPackageAvatar,
  type BotPackageFileView,
  type BotPackageHost,
  type BotPackageSchedule,
  type BotPackageV1,
} from "../../../shared/bot-package";
import { UNASSIGNED_RESPONSIBILITY } from "../../../shared/bot-soul";
import { botTemplate, templateText } from "../../../shared/bot-templates";
import { agentBackendLabel } from "../../../shared/execution-contracts";
import { withoutHiddenCharacters, withoutUnsafeText } from "../../../shared/bot-text-scan";
import type { BotScheduleRecord } from "../../../shared/bot-contracts";
import type { HostRecord, Language } from "../../../shared/contracts";
import type { BotCore } from "../bot-core";
import { BotPackageV1Schema, packageErrorText, writeBotPackage, type PackageFile } from "./bot-package-archive";
import { memoryFileText, scanBotPackage, skillForPackage } from "./bot-package-content";
import { avatarDataUrl, strippedAvatar } from "./image-metadata-strip";

export interface BotExportDeps {
  core: Pick<BotCore, "repository" | "souls" | "memory" | "skills" | "requireBot">;
  getLanguage?: () => Language;
  /** The schedules of a conversation (the Bot's direct chat's go along when picked). */
  schedules?: { list(conversationId?: string): BotScheduleRecord[] };
  /** The hosts this Mac knows: a Bot's are sent by name and address only when picked. */
  hosts?: () => readonly HostRecord[];
  now?: () => Date;
}

/** What the file never carries, whatever is picked. */
const ALWAYS_LEFT_OUT = [
  "连接器（Webhook、GitHub、GitLab）的设置、密钥和令牌",
  "聊天记录、任务、事项和工作日志",
  "主机的登录方式（密码、私钥、钥匙串里的内容）",
  "它在哪台电脑上干活",
];

const ALWAYS_LEFT_OUT_EN = [
  "Connector settings, secrets, and tokens (Webhook, GitHub, GitLab)",
  "Chat history, tasks, items, and the work journal",
  "Host login credentials (passwords, private keys, and Keychain entries)",
  "The computer the Bot runs on",
];

const oneLine = (text: string): string => withoutUnsafeText(text).replace(/\s+/gu, " ").trim();

/** The Bot's own direct chats: their schedules are the Bot's. */
function directConversations(core: BotExportDeps["core"], botId: string): string[] {
  return core.repository.snapshot().conversations.filter((conversation) => conversation.kind === "direct" && conversation.memberIds.length === 1 && conversation.memberIds[0] === botId).map((conversation) => conversation.id);
}

function botHosts(bot: BotRecord, hosts: readonly HostRecord[]): HostRecord[] {
  return (bot.hostIds ?? []).map((id) => hosts.find((host) => host.id === id)).filter((host): host is HostRecord => Boolean(host));
}

function avatarLabel(bot: BotRecord, language?: Language): string {
  switch (bot.avatarKind) {
    case "animal": return language === "en" ? bot.avatar : botAnimalLabel(bot.avatar) ?? bot.avatar;
    case "image": return language === "en" ? "Custom image" : "自定义图片";
    case "monogram": return language === "en" ? "Initials" : "名字首字";
    default: return bot.avatar;
  }
}

/** Everything the Bot could export, ticked or not, for the export dialog's first page. */
export function exportOptions(deps: BotExportDeps, botId: unknown): BotExportOptions {
  const language = deps.getLanguage?.();
  const bot = deps.core.requireBot(botId);
  const soul = deps.core.souls.get(bot.id);
  const topics = deps.core.memory.topics(bot.id, language).topics.filter((topic) => topic.count > 0);
  const schedules = directConversations(deps.core, bot.id).flatMap((id) => deps.schedules?.list(id) ?? []);
  const template = botTemplate(soul.templateId);
  return {
    botId: bot.id, name: bot.name,
    avatar: { kind: bot.avatarKind, label: avatarLabel(bot, language) },
    soulLines: soul.text ? soul.text.replace(/\n$/u, "").split("\n").length : 0,
    skills: deps.core.skills.list(bot.id).map(({ name, description }) => ({ name, description })),
    memory: topics.map(({ name, count }) => ({ topic: name, count })),
    schedules: schedules.map((schedule) => ({ id: schedule.id, name: schedule.name, enabled: schedule.enabled })),
    settings: {
      ...(bot.defaultAgent ? { agent: agentBackendLabel(bot.defaultAgent) } : {}),
      ...(bot.model ? { model: bot.model } : {}),
      ...(bot.reasoningEffort ? { reasoningEffort: bot.reasoningEffort } : {}),
      ...(template ? { template: templateText(template.name, language) } : {}),
    },
    hosts: botHosts(bot, deps.hosts?.() ?? []).map((host) => ({ id: host.id, name: host.displayName })),
  };
}

/** What a picked list keeps: everything when absent, else only the named. */
function picked<T>(all: readonly T[], names: readonly string[] | undefined, key: (entry: T) => string): T[] {
  if (names === undefined) return [...all];
  const wanted = new Set(names);
  return all.filter((entry) => wanted.has(key(entry)));
}

function parseSelection(value: unknown): BotExportSelection {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const input = value as Record<string, unknown>;
  const list = (entry: unknown): string[] | undefined => Array.isArray(entry) ? entry.filter((item): item is string => typeof item === "string").slice(0, 200) : undefined;
  const text = (entry: unknown, max: number): string | undefined => typeof entry === "string" && entry.trim() ? entry.trim().slice(0, max) : undefined;
  const skills = list(input.skills);
  const memory = list(input.memory);
  const schedules = list(input.schedules);
  const sharedBy = text(input.sharedBy, BOT_PACKAGE_SHARED_BY_MAX);
  const setupNote = text(input.setupNote, BOT_PACKAGE_NOTE_MAX);
  return {
    ...(typeof input.avatar === "boolean" ? { avatar: input.avatar } : {}),
    ...(skills ? { skills } : {}),
    ...(memory ? { memory } : {}),
    ...(schedules ? { schedules } : {}),
    ...(typeof input.settings === "boolean" ? { settings: input.settings } : {}),
    ...(typeof input.hosts === "boolean" ? { hosts: input.hosts } : {}),
    ...(sharedBy ? { sharedBy } : {}),
    ...(setupNote ? { setupNote } : {}),
  };
}

interface Built {
  bot: BotPackageV1;
  files: PackageFile[];
  views: BotPackageFileView[];
  avatarDataUrl?: string;
  notIncluded: string[];
}

/** The package for the owner's picks: its bot.json and files, as they will be written. */
export function buildExport(deps: BotExportDeps, botId: string, selection: BotExportSelection): Built {
  const { core } = deps;
  const bot = core.requireBot(botId);
  const language = deps.getLanguage?.();
  const english = language === "en";
  const notIncluded = [...(english ? ALWAYS_LEFT_OUT_EN : ALWAYS_LEFT_OUT)];
  const files: PackageFile[] = [];
  const views: BotPackageFileView[] = [];
  const addText = (path: string, role: BotPackageFileView["role"], text: string): void => {
    const bytes = Buffer.from(text, "utf8");
    files.push({ path, bytes });
    views.push({ path, role, size: bytes.length, text });
  };

  const soul = withoutHiddenCharacters(core.souls.get(bot.id).text.replace(/\r\n?/gu, "\n"));
  addText(BOT_PACKAGE_SOUL_PATH, "soul", soul);

  let avatar: BotPackageAvatar | undefined;
  let avatarUrl: string | undefined;
  const color = bot.avatarColor && /^[a-z0-9-]{1,40}$/u.test(bot.avatarColor) ? { color: bot.avatarColor } : {};
  if (selection.avatar !== false) {
    if (bot.avatarKind === "image") {
      const stripped = strippedAvatar(bot.avatar);
      if (stripped) {
        const path = `avatar.${stripped.type}` as const;
        avatar = { image: path };
        avatarUrl = avatarDataUrl(stripped.type, stripped.bytes);
        files.push({ path, bytes: stripped.bytes });
        views.push({ path, role: "avatar", size: stripped.bytes.length });
      } else notIncluded.push(english ? "Unreadable avatar image" : "它的图片（读不出来）");
    } else if (bot.avatarKind === "animal") avatar = { animal: bot.avatar };
    else if (bot.avatarKind === "emoji") avatar = { emoji: bot.avatar, ...color };
    else if (bot.avatarKind === "symbol") avatar = { symbol: bot.avatar, ...color };
    else avatar = { monogram: true, ...color };
  } else notIncluded.push(english ? "Avatar" : "它的形象");

  const skills: Array<{ name: string }> = [];
  for (const summary of picked(core.skills.list(bot.id), selection.skills, (entry) => entry.name)) {
    let text: string | undefined;
    try {
      text = core.skills.read(bot.id, summary.name).text;
    } catch { /* gone since the listing */ }
    const projected = text === undefined ? null : skillForPackage(text, summary.name);
    if (!projected) {
      notIncluded.push(english ? `Skill ${summary.name} (unreadable SKILL.md)` : `技能 ${summary.name}（SKILL.md 读不出来）`);
      continue;
    }
    skills.push({ name: summary.name });
    addText(`skills/${summary.name}/SKILL.md`, "skill", projected.text);
    if (projected.dropped.length) notIncluded.push(english
      ? `Metadata from skill ${summary.name}: ${projected.dropped.join(", ")}`
      : `技能 ${summary.name} 开头的 ${projected.dropped.join("、")}`);
  }

  // Memory goes only when named, each topic its own file.
  const wanted = new Set(selection.memory ?? []);
  const { entries, topics } = core.memory.topics(bot.id, language);
  const memory: Array<{ topic: string; path: string }> = [];
  let index = 0;
  for (const { name: topic, count } of topics) {
    if (!count || !wanted.has(topic)) continue;
    // Oldest first, as they were written.
    const lines = entries.filter((entry) => (entry.topic ?? BOT_MEMORY_MAIN_TOPIC) === topic).reverse().map((entry) => entry.text);
    if (!lines.length) continue;
    const path = topic === BOT_MEMORY_MAIN_TOPIC ? "memory/notebook.md" : `memory/topic-${(index += 1)}.md`;
    memory.push({ topic, path });
    addText(path, "memory", memoryFileText(topic || (english ? "Notebook" : ""), lines));
  }
  if (!wanted.size && entries.length) notIncluded.push(english ? "Memory (unselected)" : "它的记忆（没有选）");

  const schedules: BotPackageSchedule[] = picked(directConversations(core, bot.id).flatMap((id) => deps.schedules?.list(id) ?? []), selection.schedules, (entry) => entry.id)
    .map((schedule) => ({
      id: schedule.id.replace(/[^A-Za-z0-9_-]/gu, "-").slice(0, 80), name: oneLine(schedule.name).slice(0, 200) || (english ? "Schedule" : "计划"), prompt: withoutHiddenCharacters(schedule.prompt).slice(0, 20_000), kind: schedule.kind,
      ...(schedule.localTime ? { localTime: schedule.localTime } : {}),
      ...(schedule.timeZone ? { timeZone: schedule.timeZone } : {}),
      ...(schedule.intervalMinutes ? { intervalMinutes: schedule.intervalMinutes } : {}),
    }));

  let hosts: BotPackageHost[] | undefined;
  if (selection.hosts) {
    hosts = botHosts(bot, deps.hosts?.() ?? [])
      .filter((host) => /^[A-Za-z0-9._:%[\]-]{1,253}$/u.test(host.address) && /^[A-Za-z0-9._-]{1,64}$/u.test(host.username) && Number.isInteger(host.sshPort))
      .map((host) => ({ name: oneLine(host.displayName).slice(0, 120) || host.address, address: host.address, username: host.username, port: host.sshPort }));
  } else if (bot.hostIds?.length) notIncluded.push(english ? "Host names and addresses (unselected)" : "它用的主机（名字和地址，没有选）");

  const template = botTemplate(core.souls.get(bot.id).templateId);
  const settings = selection.settings !== false;
  if (!settings && (bot.defaultAgent || bot.model || bot.reasoningEffort)) notIncluded.push(english
    ? "Agent, model, and reasoning effort (unselected)" : "它的 Agent、模型和思考深度（没有选）");
  const purpose = bot.responsibility.trim() === UNASSIGNED_RESPONSIBILITY ? "" : oneLine(bot.responsibility).slice(0, BOT_PACKAGE_PURPOSE_MAX);
  const manifest = BotPackageV1Schema.parse({
    schemaVersion: BOT_PACKAGE_SCHEMA_VERSION,
    name: oneLine(bot.name).slice(0, 80) || "Bot",
    purpose,
    ...(avatar ? { avatar } : {}),
    ...(settings && bot.defaultAgent ? { agentHint: bot.defaultAgent } : {}),
    ...(settings && bot.model ? { model: bot.model } : {}),
    ...(settings && bot.reasoningEffort ? { reasoningEffort: bot.reasoningEffort } : {}),
    ...(template ? { templateId: template.id } : {}),
    skills, memory, schedules,
    ...(hosts?.length ? { hosts } : {}),
    ...(selection.sharedBy ? { sharedBy: oneLine(selection.sharedBy).slice(0, BOT_PACKAGE_SHARED_BY_MAX) } : {}),
    ...(selection.setupNote ? { setupNote: withoutHiddenCharacters(selection.setupNote).slice(0, BOT_PACKAGE_NOTE_MAX) } : {}),
    exportedAt: (deps.now?.() ?? new Date()).toISOString(),
  }) as BotPackageV1;
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  views.unshift({ path: BOT_PACKAGE_MANIFEST_PATH, role: "manifest", size: Buffer.byteLength(manifestText), text: manifestText });
  views.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return { bot: manifest, files, views, ...(avatarUrl ? { avatarDataUrl: avatarUrl } : {}), notIncluded };
}

const CANDIDATE_TTL_MS = 30 * 60 * 1000;
const MAX_CANDIDATES = 8;

interface Candidate {
  botId: string;
  review: BotExportReview;
  archive: Buffer;
  expiresAt: number;
}

/** One temporary candidate per export dialog: built from the picks, saved as the bytes it was reviewed as. */
export class BotExportCandidates {
  private readonly candidates = new Map<string, Candidate>();

  constructor(private readonly deps: BotExportDeps, private readonly now: () => number = Date.now) {}

  prepare(input: unknown): BotExportReview {
    const value = (input && typeof input === "object" ? input : {}) as { botId?: unknown; selection?: unknown };
    const bot = this.deps.core.requireBot(value.botId);
    this.prune();
    // One candidate per Bot: a rebuild (a changed tick) replaces the last one.
    for (const [id, candidate] of this.candidates) if (candidate.botId === bot.id) this.candidates.delete(id);
    if (this.candidates.size >= MAX_CANDIDATES) throw new Error("同时准备的导出太多了，请先关掉别的导出窗口");
    const built = buildExport(this.deps, bot.id, parseSelection(value.selection));
    let archive: Buffer;
    try {
      archive = writeBotPackage({ bot: built.bot, files: built.files, createdAt: built.bot.exportedAt });
    } catch (error) {
      throw new Error(packageErrorText(error));
    }
    const texts = built.views.filter((view) => view.text !== undefined && view.role !== "manifest").map((view) => ({ path: view.path, text: view.text! }));
    const flags = scanBotPackage(built.bot, texts);
    const candidateId = randomUUID();
    const expiresAt = this.now() + CANDIDATE_TTL_MS;
    const review: BotExportReview = {
      candidateId,
      fileName: botPackageFileName(built.bot.name),
      bot: built.bot,
      files: built.views,
      ...(built.avatarDataUrl ? { avatarDataUrl: built.avatarDataUrl } : {}),
      notIncluded: built.notIncluded,
      flags,
      blocked: flags.some((flag) => flag.kind === "secret"),
      totalBytes: built.views.reduce((total, view) => total + view.size, 0),
      compressedBytes: archive.length,
      expiresAt: new Date(expiresAt).toISOString(),
    };
    this.candidates.set(candidateId, { botId: bot.id, review, archive, expiresAt });
    return review;
  }

  /** The live candidate; null once released or expired. */
  get(candidateId: unknown): Candidate | null {
    if (typeof candidateId !== "string") return null;
    const candidate = this.candidates.get(candidateId);
    return candidate && candidate.expiresAt > this.now() ? candidate : null;
  }

  release(candidateId: unknown): void {
    if (typeof candidateId === "string") this.candidates.delete(candidateId);
  }

  private prune(): void {
    for (const [id, candidate] of this.candidates) if (candidate.expiresAt <= this.now()) this.candidates.delete(id);
  }
}
