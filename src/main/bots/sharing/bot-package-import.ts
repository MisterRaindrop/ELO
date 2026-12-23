// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/main/bots/bot-package-apply.ts, src/main/bots/sharing/bot-share-receive.ts and
// src/shared/bots/bot-package.ts's planBotFromPackage: an import is read once into a draft, shown as a
// preview (every word of it untrusted), and created from that same draft with what the user kept. A
// name another Bot has gets a free one suggested; an animal another Bot wears gets a free one. Skills
// go only into the new Bot's own skills folder, by validated name; schedules arrive paused.
import { randomUUID } from "node:crypto";
import { botAnimalFor, isBotAnimal } from "../../../shared/bot-animals";
import { BOT_MEMORY_ENTRY_MAX, MAX_AVATAR_IMAGE_CHARS, type BotDraftInput, type ReasoningEffort } from "../../../shared/bot-contracts";
import { BOT_MEMORY_ARCHIVE_TOPIC, BOT_MEMORY_MAIN_TOPIC, BOT_SOUL_MAX, type NewBotResult } from "../../../shared/bot-core-contracts";
import {
  BOT_IMPORT_APP_LABELS,
  BOT_PACKAGE_SOUL_PATH,
  type BotImportChoice,
  type BotImportOrigin,
  type BotImportPreview,
  type BotPackageHost,
  type BotPackageSchedule,
  type BotShareFlag,
} from "../../../shared/bot-package";
import { botTemplate, templateText } from "../../../shared/bot-templates";
import { agentBackendLabel, isAgentBackendId } from "../../../shared/execution-contracts";
import type { HostRecord } from "../../../shared/contracts";
import type { BotScheduleDraft, BotScheduleRecord } from "../../../shared/bot-contracts";
import { lineHoldsSecret, withoutHiddenCharacters, withoutUnsafeText } from "../../../shared/bot-text-scan";
import type { BotCore } from "../bot-core";
import { freeBotName } from "../bot-new";
import { withoutInsertedRole } from "../../../shared/bot-soul";
import { BOT_MEMORY_MAX_ENTRIES, holdsSecret, memoryTopic } from "../BotMemory";
import { packageErrorText, readBotPackage } from "./bot-package-archive";
import { memoryFileLines, scanBotPackage } from "./bot-package-content";
import { importedSkill, untrustedText } from "./bot-import-sources";
import type { BotShareStore } from "./bot-share-store";
import { avatarDataUrl, strippedImage, type AvatarImageType } from "./image-metadata-strip";

/** One import, read once: what the preview shows and what the new Bot is made from. */
export interface ImportDraft {
  origin: BotImportOrigin;
  name: string;
  purpose: string;
  avatar?: { kind: "animal"; animal: string } | { kind: "image"; type: AvatarImageType; bytes: Buffer } | { kind: "emoji" | "symbol" | "monogram"; value: string; color?: string };
  soul: { text: string; leftOut: number } | null;
  skills: Array<{ name: string; description: string; text: string; refused?: string; leftOut?: number; dropped?: string[] }>;
  memory: Array<{ topic: string; lines: string[] }>;
  schedules: BotPackageSchedule[];
  settings: { agentHint?: string; model?: string; reasoningEffort?: ReasoningEffort; templateId?: string };
  hosts: BotPackageHost[];
  setupNote?: string;
  sharedBy?: string;
  exportedAt?: string;
  notIncluded: string[];
  flags: BotShareFlag[];
}

/** A memory topic name Moshi keeps: one line, no slashes, at most 40 characters. */
function safeTopic(topic: string): string {
  const cleaned = withoutUnsafeText(topic).replace(/[/\\]+/gu, "-").replace(/\s+/gu, " ").trim().slice(0, 40);
  try {
    return memoryTopic(cleaned);
  } catch {
    return "导入";
  }
}

/** A package file's draft: verified, then each part read as untrusted text. */
export function readPackageDraft(archive: Uint8Array, fileName: string): ImportDraft {
  let read: ReturnType<typeof readBotPackage>;
  try {
    read = readBotPackage(archive);
  } catch (error) {
    throw new Error(packageErrorText(error));
  }
  const { bot, files, droppedKeys } = read;
  const textOf = (path: string): string | undefined => {
    const bytes = files.get(path);
    if (!bytes || bytes.includes(0)) return undefined;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n?/gu, "\n");
    } catch {
      return undefined;
    }
  };
  const notIncluded: string[] = droppedKeys.length ? [`这个版本不认识的设置：${droppedKeys.slice(0, 12).join("、")}${droppedKeys.length > 12 ? " 等" : ""}`] : [];
  const soulText = textOf(BOT_PACKAGE_SOUL_PATH);
  const soul = soulText === undefined ? null : untrustedText(soulText.slice(0, BOT_SOUL_MAX));
  if (soulText && soulText.length > BOT_SOUL_MAX) notIncluded.push(`灵魂超过 ${BOT_SOUL_MAX} 个字符的部分`);
  if (soulText === undefined) notIncluded.push("灵魂（读不出来）");
  if (soul?.leftOut) notIncluded.push(`灵魂里 ${soul.leftOut} 行看起来含有密钥，没有带过来`);

  let avatar: ImportDraft["avatar"];
  if (bot.avatar && "image" in bot.avatar) {
    const type = bot.avatar.image.slice("avatar.".length) as AvatarImageType;
    const bytes = files.get(bot.avatar.image);
    const stripped = bytes ? strippedImage(type, bytes) : null;
    if (!stripped) notIncluded.push("它的图片（不是有效的图片）");
    // Moshi keeps a picture inline only up to its avatar size; a larger one gives way to an animal.
    else if (avatarDataUrl(type, stripped).length > MAX_AVATAR_IMAGE_CHARS) notIncluded.push("它的图片（太大）");
    else avatar = { kind: "image", type, bytes: stripped };
  } else if (bot.avatar && "animal" in bot.avatar) avatar = { kind: "animal", animal: bot.avatar.animal };
  else if (bot.avatar && "emoji" in bot.avatar) avatar = { kind: "emoji", value: bot.avatar.emoji, ...(bot.avatar.color ? { color: bot.avatar.color } : {}) };
  else if (bot.avatar && "symbol" in bot.avatar) avatar = { kind: "symbol", value: bot.avatar.symbol, ...(bot.avatar.color ? { color: bot.avatar.color } : {}) };
  else if (bot.avatar && "monogram" in bot.avatar) avatar = { kind: "monogram", value: "", ...(bot.avatar.color ? { color: bot.avatar.color } : {}) };

  const skills = bot.skills.map(({ name }) => importedSkill(name, textOf(`skills/${name}/SKILL.md`)));
  for (const skill of skills) if (skill.dropped?.length) notIncluded.push(`技能 ${skill.name} 开头的 ${skill.dropped.join("、")}`);

  // Memory is read only up to what one Bot keeps, across every topic, each line cut to an entry's
  // length: a small file of many short lines can't grow into a huge preview.
  const memory: ImportDraft["memory"] = [];
  let room = BOT_MEMORY_MAX_ENTRIES;
  let over = 0;
  let cut = 0;
  for (const note of bot.memory) {
    const text = textOf(note.path);
    if (text === undefined) { notIncluded.push(`记忆“${note.topic || "记事本"}”（读不出来）`); continue; }
    // Secrets are found across the whole file (a key block over several bullets goes whole) before any entry is taken.
    const read = memoryFileLines(text, room);
    over += read.total - read.lines.length;
    cut += read.cut;
    if (read.secret) notIncluded.push(`记忆“${note.topic || "记事本"}”里 ${read.secret} 条看起来含有密钥，没有带过来`);
    room -= read.lines.length;
    if (read.lines.length) memory.push({ topic: note.topic === BOT_MEMORY_MAIN_TOPIC ? BOT_MEMORY_MAIN_TOPIC : safeTopic(note.topic), lines: read.lines });
  }
  if (over) notIncluded.push(`超出的 ${over} 条记忆（一个 Bot 最多 ${BOT_MEMORY_MAX_ENTRIES} 条）`);
  if (cut) notIncluded.push(`${cut} 条记忆超过 ${BOT_MEMORY_ENTRY_MAX} 个字的部分`);

  // One-line text, by the same detector as every document: a line holding a secret doesn't come.
  const oneLine = (value: string | undefined, what: string): string => {
    const text = withoutUnsafeText(value ?? "").replace(/\s+/gu, " ").trim();
    if (text && lineHoldsSecret(text, holdsSecret)) { notIncluded.push(`${what}（看起来含有密钥）`); return ""; }
    return text;
  };
  const purpose = oneLine(bot.purpose, "它的职责");
  const sharedBy = oneLine(bot.sharedBy, "署名");
  const schedules = bot.schedules.map((schedule) => ({ ...schedule, name: oneLine(schedule.name, "一个自动推进计划的名字") || "计划", prompt: untrustedText(schedule.prompt).text }));
  const setupNote = bot.setupNote ? untrustedText(bot.setupNote).text : undefined;
  const flags = scanBotPackage(bot, [
    ...(soul ? [{ path: BOT_PACKAGE_SOUL_PATH, text: soul.text }] : []),
    ...skills.filter((skill) => !skill.refused).map((skill) => ({ path: `skills/${skill.name}/SKILL.md`, text: skill.text })),
  ]).filter((flag) => flag.kind !== "secret");
  return {
    origin: { kind: "package", fileName, ...(bot.exportedAt ? { exportedAt: bot.exportedAt } : {}), ...(sharedBy ? { sharedBy } : {}) },
    name: oneLine(bot.name, "它的名字") || "导入的 Bot", purpose,
    ...(avatar ? { avatar } : {}), soul, skills, memory, schedules,
    settings: {
      ...(bot.agentHint ? { agentHint: bot.agentHint } : {}),
      ...(bot.model ? { model: bot.model } : {}),
      ...(bot.reasoningEffort ? { reasoningEffort: bot.reasoningEffort } : {}),
      ...(bot.templateId && botTemplate(bot.templateId) ? { templateId: bot.templateId } : {}),
    },
    hosts: (bot.hosts ?? []).map((entry) => ({ ...entry, name: withoutUnsafeText(entry.name).trim() || entry.address })),
    ...(setupNote ? { setupNote } : {}),
    ...(sharedBy ? { sharedBy } : {}),
    exportedAt: bot.exportedAt,
    notIncluded, flags,
  };
}

export interface BotImportDeps {
  core: Pick<BotCore, "repository" | "souls" | "memory" | "skills">;
  shares: BotShareStore;
  schedules?: { save(draft: BotScheduleDraft): BotScheduleRecord };
  hosts?: () => readonly HostRecord[];
  /** Agents this Mac has, by id, with their label; a hint for another goes unused. */
  agents?: () => ReadonlyArray<{ id: string; label: string }>;
  seed?: () => string;
  now?: () => number;
}

const PREVIEW_TTL_MS = 30 * 60 * 1000;
const MAX_PREVIEWS = 8;

function matchHost(host: BotPackageHost, hosts: readonly HostRecord[]): HostRecord | undefined {
  return hosts.find((candidate) => candidate.address.toLowerCase() === host.address.toLowerCase() && candidate.username === host.username && candidate.sshPort === host.port);
}

/** The place a Bot came from, as its shared-from line keeps it. */
function placeOf(origin: BotImportOrigin): string {
  return origin.kind === "package" ? origin.fileName : origin.path;
}

/** Imports being looked at: each draft kept until it is applied, released or expires. */
export class BotImportPreviews {
  private readonly drafts = new Map<string, { draft: ImportDraft; expiresAt: number; freeAnimal?: string }>();

  constructor(private readonly deps: BotImportDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Keeps the draft and returns what the preview shows. */
  preview(draft: ImportDraft): BotImportPreview {
    for (const [id, entry] of this.drafts) if (entry.expiresAt <= this.now()) this.drafts.delete(id);
    if (this.drafts.size >= MAX_PREVIEWS) {
      const oldest = [...this.drafts.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt)[0];
      if (oldest) this.drafts.delete(oldest[0]);
    }
    const previewId = randomUUID();
    const expiresAt = this.now() + PREVIEW_TTL_MS;
    const view = this.view(previewId, draft, expiresAt);
    this.drafts.set(previewId, { draft, expiresAt, freeAnimal: view.freeAnimal });
    return view;
  }

  release(previewId: unknown): void {
    if (typeof previewId === "string") this.drafts.delete(previewId);
  }

  private view(previewId: string, draft: ImportDraft, expiresAt: number): BotImportPreview {
    const bots = this.deps.core.repository.snapshot().bots;
    const suggestedName = freeBotName(bots, draft.name);
    const worn = new Set(bots.filter((bot) => bot.avatarKind === "animal").map((bot) => bot.avatar));
    const hosts = this.deps.hosts?.() ?? [];
    const agent = draft.settings.agentHint ? this.deps.agents?.().find((entry) => entry.id === draft.settings.agentHint) : undefined;
    const template = botTemplate(draft.settings.templateId);
    const avatar: BotImportPreview["avatar"] = draft.avatar?.kind === "animal" ? { kind: "animal", animal: draft.avatar.animal, taken: worn.has(draft.avatar.animal) }
      : draft.avatar?.kind === "image" ? { kind: "image", dataUrl: avatarDataUrl(draft.avatar.type, draft.avatar.bytes) }
        : draft.avatar ? { kind: draft.avatar.kind, value: draft.avatar.value } : undefined;
    const preferred = draft.avatar?.kind === "animal" && !worn.has(draft.avatar.animal) ? draft.avatar.animal : undefined;
    return {
      previewId, origin: draft.origin, name: draft.name, suggestedName,
      nameTaken: suggestedName !== draft.name.replace(/\s+/gu, " ").trim(),
      purpose: draft.purpose,
      ...(avatar ? { avatar } : {}),
      freeAnimal: preferred ?? botAnimalFor(`${draft.name}:${previewId}`, worn),
      soul: draft.soul,
      skills: draft.skills.map(({ name, description, text, refused }) => ({ name, description, text, ...(refused ? { refused } : {}) })),
      memory: draft.memory,
      schedules: draft.schedules,
      settings: {
        ...(draft.settings.agentHint ? { agentHint: draft.settings.agentHint, agentLabel: agent?.label ?? `${agentBackendLabel(draft.settings.agentHint)}（这台 Mac 上没有）` } : {}),
        ...(draft.settings.model ? { model: draft.settings.model } : {}),
        ...(draft.settings.reasoningEffort ? { reasoningEffort: draft.settings.reasoningEffort } : {}),
        ...(template ? { templateId: template.id, templateName: templateText(template.name) } : {}),
      },
      hosts: draft.hosts.map((host) => {
        const matched = matchHost(host, hosts);
        return { ...host, ...(matched ? { matchedHostId: matched.id, matchedName: matched.displayName } : {}) };
      }),
      ...(draft.setupNote ? { setupNote: draft.setupNote } : {}),
      ...(draft.sharedBy ? { sharedBy: draft.sharedBy } : {}),
      notIncluded: draft.notIncluded,
      flags: draft.flags,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  /**
   * Creates the Bot from the kept draft and what the user kept of it. Every part is checked again as
   * it is saved (the stores refuse secrets and bad names); a part that fails is named in the new
   * chat's first note instead of stopping the rest. A taken name is refused, with a free one offered.
   */
  apply(value: unknown): NewBotResult {
    const choice = parseChoice(value);
    const entry = this.drafts.get(choice.previewId);
    if (!entry || entry.expiresAt <= this.now()) throw new Error("这次导入已经过期，请重新选择要导入的 Bot");
    const { draft } = entry;
    const { repository, souls, skills: skillStore, memory } = this.deps.core;
    const bots = repository.snapshot().bots;
    const name = choice.name.replace(/\s+/gu, " ").trim().slice(0, 80);
    if (!name) throw new Error("给导入的 Bot 起个名字");
    if (bots.some((bot) => bot.name.trim().toLowerCase() === name.toLowerCase())) throw new Error(`已经有叫“${name}”的 Bot 了，可以叫“${freeBotName(bots, name)}”`);
    const keeps = (list: string[] | undefined, key: string): boolean => list === undefined || list.includes(key);

    // The picture: the image or emoji it had, else an animal no other Bot wears (the one picked while free).
    const worn = new Set(bots.filter((bot) => bot.avatarKind === "animal").map((bot) => bot.avatar));
    const wantsAvatar = choice.avatar !== false;
    let look: Pick<BotDraftInput, "avatar" | "avatarKind" | "avatarColor">;
    if (wantsAvatar && draft.avatar?.kind === "image" && !choice.animal) look = { avatar: avatarDataUrl(draft.avatar.type, draft.avatar.bytes), avatarKind: "image" };
    else if (wantsAvatar && (draft.avatar?.kind === "emoji" || draft.avatar?.kind === "symbol" || draft.avatar?.kind === "monogram") && !choice.animal) look = { avatar: draft.avatar.value, avatarKind: draft.avatar.kind, ...(draft.avatar.color ? { avatarColor: draft.avatar.color } : {}) };
    else {
      const asked = choice.animal ?? (wantsAvatar && draft.avatar?.kind === "animal" ? draft.avatar.animal : undefined);
      // The animal the preview offered when the asked one is taken, while it is still free.
      const offered = entry.freeAnimal && !worn.has(entry.freeAnimal) ? entry.freeAnimal : undefined;
      const animal = asked && isBotAnimal(asked) && !worn.has(asked) ? asked : offered ?? botAnimalFor(this.deps.seed?.() ?? `${name}:${this.now()}`, worn);
      look = { avatar: animal, avatarKind: "animal" };
    }

    const settings = choice.settings !== false;
    const agentHint = settings && draft.settings.agentHint && isAgentBackendId(draft.settings.agentHint) && this.deps.agents?.().some((agent) => agent.id === draft.settings.agentHint) ? draft.settings.agentHint : undefined;
    const hosts = choice.hosts !== false ? draft.hosts.map((host) => matchHost(host, this.deps.hosts?.() ?? [])?.id).filter((id): id is string => Boolean(id)) : [];
    const soulText = choice.soul !== false && draft.soul ? withoutInsertedRole(draft.soul.text, draft.name, draft.purpose) : undefined;
    const created = repository.createBot({
      name, ...look,
      responsibility: draft.purpose.slice(0, 2_000),
      environment: hosts.length ? `${hosts.length} 台主机` : "不限主机",
      ...(hosts.length ? { hostIds: [...new Set(hosts)] } : {}),
      ...(agentHint ? { defaultAgent: agentHint } : {}),
      ...(agentHint && (agentHint === "claude" || agentHint === "codex") && draft.settings.model ? { model: draft.settings.model } : {}),
      ...(settings && draft.settings.reasoningEffort ? { reasoningEffort: draft.settings.reasoningEffort } : {}),
    });
    const botId = created.bot.id;
    const brought: string[] = [];
    const failed: string[] = [];
    try {
      if (soulText !== undefined) {
        try { souls.save(botId, soulText); brought.push("灵魂"); } catch (error) { failed.push(`灵魂（${errorText(error)}）`); }
      }
      if (settings && draft.settings.templateId && botTemplate(draft.settings.templateId)) souls.setTemplate(botId, draft.settings.templateId);
      const skillNames: string[] = [];
      for (const skill of draft.skills) {
        if (skill.refused || !keeps(choice.skills, skill.name)) continue;
        try { skillStore.save(botId, { name: skill.name, text: skill.text }); skillNames.push(skill.name); } catch (error) { failed.push(`技能 ${skill.name}（${errorText(error)}）`); }
      }
      if (skillNames.length) brought.push(`${skillNames.length} 个技能（${skillNames.join("、")}）`);
      let lines = 0;
      for (const note of draft.memory) {
        if (!keeps(choice.memory, note.topic)) continue;
        const topic = note.topic === BOT_MEMORY_ARCHIVE_TOPIC ? BOT_MEMORY_ARCHIVE_TOPIC : note.topic;
        for (const line of note.lines) {
          try { memory.save(botId, { text: line, topic }); lines += 1; } catch (error) { failed.push(`一条记忆（${errorText(error)}）`); break; }
        }
      }
      if (lines) brought.push(`${lines} 条记忆`);
      let paused = 0;
      for (const schedule of draft.schedules) {
        if (!keeps(choice.schedules, schedule.id) || !this.deps.schedules) continue;
        try {
          this.deps.schedules.save({
            conversationId: created.conversation.id, name: schedule.name, prompt: schedule.prompt, kind: schedule.kind, enabled: false,
            ...(schedule.localTime ? { localTime: schedule.localTime } : {}),
            ...(schedule.timeZone ? { timeZone: schedule.timeZone } : {}),
            ...(schedule.intervalMinutes ? { intervalMinutes: schedule.intervalMinutes } : {}),
          });
          paused += 1;
        } catch (error) { failed.push(`自动推进计划“${schedule.name}”（${errorText(error)}）`); }
      }
      if (paused) brought.push(`${paused} 个自动推进计划（都已暂停，确认旧的不再运行后再打开）`);
      const origin = draft.origin;
      this.deps.shares.recordImport({
        botId, source: origin.kind, name: draft.name, place: placeOf(origin),
        ...(draft.sharedBy ? { sharedBy: draft.sharedBy } : {}),
        ...(draft.exportedAt ? { exportedAt: draft.exportedAt } : {}),
      });
      const from = origin.kind === "package" ? `文件 ${origin.fileName}` : `${BOT_IMPORT_APP_LABELS[origin.kind]}（${origin.path}）`;
      repository.appendMessage({
        conversationId: created.conversation.id, sender: "system",
        text: [
          `${name} 从${from}导入${brought.length ? `，带来了：${brought.join("、")}` : ""}。`,
          ...(failed.length ? [`没有导入：${failed.join("；")}。`] : []),
          "密钥、令牌和登录信息从不随 Bot 导入；需要的连接请在这里重新设置。",
        ].join("\n"),
      });
    } catch (error) {
      // Something past the Bot itself broke: take the half-made Bot away again.
      try {
        for (const skill of skillStore.list(botId)) skillStore.delete(botId, skill.name);
        repository.deleteBot(botId);
      } catch { /* best effort */ }
      throw error;
    }
    this.drafts.delete(choice.previewId);
    return { bot: repository.getBot(botId) ?? created.bot, conversation: created.conversation };
  }
}

function parseChoice(value: unknown): BotImportChoice {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的请求");
  const input = value as Record<string, unknown>;
  if (typeof input.previewId !== "string" || !input.previewId) throw new Error("无效的导入");
  if (typeof input.name !== "string") throw new Error("给导入的 Bot 起个名字");
  const list = (entry: unknown): string[] | undefined => Array.isArray(entry) ? entry.filter((item): item is string => typeof item === "string").slice(0, 500) : undefined;
  const flag = (entry: unknown): boolean | undefined => typeof entry === "boolean" ? entry : undefined;
  const skills = list(input.skills);
  const memory = list(input.memory);
  const schedules = list(input.schedules);
  return {
    previewId: input.previewId, name: input.name,
    ...(typeof input.animal === "string" && input.animal ? { animal: input.animal } : {}),
    ...(flag(input.soul) !== undefined ? { soul: flag(input.soul) } : {}),
    ...(flag(input.avatar) !== undefined ? { avatar: flag(input.avatar) } : {}),
    ...(skills ? { skills } : {}),
    ...(memory ? { memory } : {}),
    ...(schedules ? { schedules } : {}),
    ...(flag(input.settings) !== undefined ? { settings: flag(input.settings) } : {}),
    ...(flag(input.hosts) !== undefined ? { hosts: flag(input.hosts) } : {}),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
