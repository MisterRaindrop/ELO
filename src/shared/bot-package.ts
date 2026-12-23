// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/shared/bots/bot-package.ts and bot-import.ts: a shared Bot as one file. Orca shares a Bot
// through a link to its cloud; Moshi has no cloud, so the same package is a file the user saves and
// hands over (`.moshibot`, a gzip-compressed tar). Its parts, what an export review shows, what an
// import preview shows, and the channels both use. No filesystem work here.
import type { AgentBackendId } from "./execution-contracts";
import type { BotScheduleKind, ReasoningEffort } from "./bot-contracts";
import type { BotTextFlagKind } from "./bot-text-scan";

export const BOT_PACKAGE_EXTENSION = "moshibot";
export const BOT_PACKAGE_SCHEMA_VERSION = 1;
/** The inventory: every other file's path, size and SHA-256, and a digest over them. First in the archive. */
export const BOT_PACKAGE_TRANSPORT_PATH = "moshi.bot/transport.json";
/** What the Bot is, as data: its name, picture, settings and the parts the archive carries. */
export const BOT_PACKAGE_MANIFEST_PATH = "moshi.bot/bot.json";
export const BOT_PACKAGE_SOUL_PATH = "SOUL.md";
export const BOT_PACKAGE_AVATAR_PATHS = ["avatar.png", "avatar.jpg", "avatar.webp"] as const;
export type BotPackageAvatarPath = (typeof BOT_PACKAGE_AVATAR_PATHS)[number];
/** The most a package file may weigh, compressed and unpacked. */
export const BOT_PACKAGE_MAX_BYTES = 16 * 1024 * 1024;
export const BOT_PACKAGE_PURPOSE_MAX = 200;
export const BOT_PACKAGE_NOTE_MAX = 2_000;
export const BOT_PACKAGE_SHARED_BY_MAX = 80;
export const BOT_PACKAGE_MEMORY_LINES_MAX = 300;

/** A picture by kind: one of the app's animals, an emoji or symbol, the name's initial, or the archive's image. */
export type BotPackageAvatar =
  | { animal: string; color?: string }
  | { emoji: string; color?: string }
  | { symbol: string; color?: string }
  | { monogram: true; color?: string }
  | { image: BotPackageAvatarPath };

export interface BotPackageSchedule {
  id: string;
  name: string;
  prompt: string;
  kind: BotScheduleKind;
  localTime?: string;
  timeZone?: string;
  intervalMinutes?: number;
}

/** A host the Bot used, only when the owner chose to send them: how to recognize it, never how to log in. */
export interface BotPackageHost {
  name: string;
  address: string;
  username: string;
  port: number;
}

/** bot.json. */
export interface BotPackageV1 {
  schemaVersion: 1;
  name: string;
  purpose: string;
  avatar?: BotPackageAvatar;
  /** The Agent it ran on; the recipient's Moshi uses it only when it has that Agent. */
  agentHint?: AgentBackendId;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  /** The built-in template it was made from. */
  templateId?: string;
  skills: Array<{ name: string }>;
  /** Memory by topic ("" the notebook), each a `memory/<file>.md` of `- line`s. */
  memory: Array<{ topic: string; path: string }>;
  schedules: BotPackageSchedule[];
  hosts?: BotPackageHost[];
  /** Who made the file, as the owner typed it; shown to the recipient. */
  sharedBy?: string;
  /** Shown to the recipient verbatim, as untrusted text. */
  setupNote?: string;
  exportedAt: string;
}

// ---- Export: what can be picked, and the review of exactly what leaves ----

export interface BotExportOptions {
  botId: string;
  name: string;
  avatar: { kind: string; label: string };
  soulLines: number;
  skills: Array<{ name: string; description: string }>;
  memory: Array<{ topic: string; count: number }>;
  schedules: Array<{ id: string; name: string; enabled: boolean }>;
  settings: { agent?: string; model?: string; reasoningEffort?: string; template?: string };
  /** The Bot's hosts by name: sent only when picked. */
  hosts: Array<{ id: string; name: string }>;
}

/** The owner's picks: absent lists mean everything, except memory, which goes only when named. */
export interface BotExportSelection {
  avatar?: boolean;
  skills?: string[];
  memory?: string[];
  schedules?: string[];
  settings?: boolean;
  hosts?: boolean;
  sharedBy?: string;
  setupNote?: string;
}

export interface BotShareFlag {
  /** A package path, or `bot.json#<field>` for a manifest string. */
  where: string;
  line: number | null;
  kind: BotTextFlagKind;
}

export type BotPackageRole = "manifest" | "soul" | "avatar" | "skill" | "memory";

export interface BotPackageFileView {
  path: string;
  role: BotPackageRole;
  size: number;
  /** The exact text that is written, for every text file; absent for the picture. */
  text?: string;
}

/** One export ready to save: the bytes are built, and this is what they hold. */
export interface BotExportReview {
  candidateId: string;
  fileName: string;
  bot: BotPackageV1;
  files: BotPackageFileView[];
  /** The picture as it goes out, metadata stripped. */
  avatarDataUrl?: string;
  /** What the Bot has that the file never carries, in the review's words. */
  notIncluded: string[];
  flags: BotShareFlag[];
  /** A flagged secret: nothing is saved until the part holding it is left out. */
  blocked: boolean;
  totalBytes: number;
  compressedBytes: number;
  expiresAt: string;
}

export interface BotExportSaved {
  path: string;
  fileName: string;
  bytes: number;
}

// ---- Import: from a package file, or from another app's Bot on this Mac ----

export const BOT_IMPORT_APPS = ["openclaw", "hermes"] as const;
export type BotImportApp = (typeof BOT_IMPORT_APPS)[number];
export const BOT_IMPORT_APP_LABELS: Record<BotImportApp | "folder" | "package", string> = {
  openclaw: "OpenClaw",
  hermes: "Hermes",
  folder: "导出文件夹",
  package: "Moshi Bot 文件",
};

/** A Bot found in another app on this Mac. */
export interface BotImportCandidate {
  /** The old Bot's id in its app. */
  agent: string;
  name: string;
  /** Its folder, with the home folder as `~`. */
  path: string;
  /** The folder as this Mac reads it; the import is checked against a fresh find before it is read. */
  absolutePath: string;
  /** The Moshi Bot an earlier import made from it, while that Bot still exists. */
  importedAs?: { botId: string; name: string };
}

export interface BotImportSource {
  app: BotImportApp;
  /** The app's folder, with the home folder as `~`. */
  home: string;
  bots: BotImportCandidate[];
}

export type BotImportOrigin =
  | { kind: "package"; fileName: string; exportedAt?: string; sharedBy?: string }
  | { kind: BotImportApp; path: string; agent: string }
  | { kind: "folder"; path: string };

export interface BotImportSkillView {
  name: string;
  description: string;
  /** The SKILL.md as it would be written: its front matter cut down to name and description. */
  text: string;
  /** Why it cannot come over; it is shown but not ticked. */
  refused?: string;
}

/** Everything an import would bring, shown before anything is saved. All of its text is untrusted. */
export interface BotImportPreview {
  previewId: string;
  origin: BotImportOrigin;
  /** The name it had. */
  name: string;
  /** A name no Bot here has: the original while free. */
  suggestedName: string;
  nameTaken: boolean;
  purpose: string;
  /** Its picture: the animal it wore (taken by another Bot here or not), or its image. */
  avatar?: { kind: "animal"; animal: string; taken: boolean } | { kind: "image"; dataUrl: string } | { kind: "emoji" | "symbol" | "monogram"; value: string };
  /** The animal it wears here when its own is taken or it had none. */
  freeAnimal: string;
  soul: { text: string; leftOut: number } | null;
  skills: BotImportSkillView[];
  memory: Array<{ topic: string; lines: string[] }>;
  schedules: BotPackageSchedule[];
  settings: { agentHint?: string; agentLabel?: string; model?: string; reasoningEffort?: string; templateId?: string; templateName?: string };
  /** Hosts the file named, each matched to one here by address when there is one. */
  hosts: Array<BotPackageHost & { matchedHostId?: string; matchedName?: string }>;
  setupNote?: string;
  sharedBy?: string;
  /** What did not come, and why: dropped keys, refused files, lines left out. */
  notIncluded: string[];
  flags: BotShareFlag[];
  expiresAt: string;
}

/** What the user kept of a preview. Absent lists keep every part that can come. */
export interface BotImportChoice {
  previewId: string;
  name: string;
  animal?: string;
  soul?: boolean;
  avatar?: boolean;
  skills?: string[];
  memory?: string[];
  schedules?: string[];
  settings?: boolean;
  hosts?: boolean;
}

/** Where an imported Bot came from: shown under its name. */
export interface BotSharedFrom {
  botId: string;
  source: "package" | BotImportApp | "folder";
  /** The name the Bot had there. */
  name: string;
  /** The package's file name, or the folder (`~` for the home folder). */
  place: string;
  sharedBy?: string;
  exportedAt?: string;
  importedAt: string;
}

export interface BotExportRecord {
  id: string;
  botId: string;
  fileName: string;
  parts: { skills: number; memory: number; schedules: number; avatar: boolean; hosts: boolean };
  bytes: number;
  at: string;
}

/** A Bot's sharing as the phone reads it: where it came from, and its recent exports. */
export interface BotSharingStatus {
  botId: string;
  sharedFrom: BotSharedFrom | null;
  exports: BotExportRecord[];
}

export const botShareChannels = {
  /** `{ botId }` → `BotExportOptions`. */
  exportOptions: "bot-share:export-options",
  /** `{ botId, selection: BotExportSelection }` → `BotExportReview`. */
  exportPrepare: "bot-share:export-prepare",
  /** `{ candidateId }` → `BotExportSaved`, or null when the save dialog was cancelled. */
  exportSave: "bot-share:export-save",
  /** `{ candidateId }`: the dialog closed without saving. */
  exportRelease: "bot-share:export-release",
  /** Opens a `.moshibot` file → `BotImportPreview`, or null when cancelled. */
  importPick: "bot-share:import-pick",
  /** → `BotImportSource[]`: Bots OpenClaw and Hermes keep on this Mac. */
  importSources: "bot-share:import-sources",
  /** `{ app, path }` (a found Bot's absolute path) → `BotImportPreview`. */
  importSourcePreview: "bot-share:import-source-preview",
  /** Opens an export folder another app's Bot wrote → `BotImportPreview`, or null when cancelled. */
  importFolderPick: "bot-share:import-folder-pick",
  /** `BotImportChoice` → `NewBotResult`. */
  importApply: "bot-share:import-apply",
  /** `{ previewId }`: the dialog closed without importing. */
  importRelease: "bot-share:import-release",
  /** `{ botId }` → `BotSharingStatus`. */
  status: "bot-share:status",
} as const;

// ---- Where a Bot's work runs: this Mac, or one of the hosts it may use ----

/** A Bot's computer as its settings and a group room show it. */
export interface BotComputerPin {
  botId: string;
  /** `moshi-core` for this Mac, or a host id. */
  hostId: string;
  label: string;
}

export type BotComputerBlock = "offline" | "not-installed" | "local-only" | "not-allowed" | "unknown-host";

export interface BotComputerRow {
  /** `moshi-core` for this Mac. */
  hostId: string;
  label: string;
  /** Only built-in labels have a translation. Host display names are user content. */
  labelEn?: string;
  /** user@address, for a host. */
  detail?: string;
  group: "ready" | "unavailable";
  blocked?: BotComputerBlock;
  /** Why it isn't available, in the picker's words. */
  hint?: string;
  hintEn?: string;
  /** A host record that is this Mac: its commands run here, not over ssh. */
  isThisMac?: boolean;
}

export interface BotComputerChoices {
  botId: string;
  /** The pinned computer; null follows the conversation's workspace. */
  current: string | null;
  /** The Agent the rows were checked for. */
  agentLabel: string;
  agentLabelEn?: string;
  rows: BotComputerRow[];
}

export const botComputerChannels = {
  /** `{ botId, refresh?, check? }` → `BotComputerChoices`; `check: false` asks no host (a quick first answer). */
  choices: "bot-computer:choices",
  /** `{ botId, hostId: string | null }` → `BotComputerChoices`. */
  set: "bot-computer:set",
  /** → `BotComputerPin[]`: every Bot with a computer of its own. */
  list: "bot-computer:list",
} as const;

/** A short label for a package's file name: the Bot's name, made safe for a file system. */
export function botPackageFileName(name: string): string {
  const base = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 60) || "Bot";
  return `${base}.${BOT_PACKAGE_EXTENSION}`;
}
