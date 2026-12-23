// A Bot's identity and what it keeps: its soul, memory by topic with a change history, its journal of
// finished work, its own skills, memory tidy-ups, templates and the new-Bot flow.
import type { BotConversationRecord, BotDraftInput, BotMemoryChange, BotMemoryEntry, BotRecord } from "./bot-contracts";
import type { RepoRuleTrigger } from "./repo-rules";

/** Who the Bot is: the user's document, separate from what it remembers. */
export interface BotSoulView {
  botId: string;
  text: string;
  /** Its first paragraph that is not a heading: what the Bot is for. */
  description?: string;
  /** The template it was made from, when there was one. */
  templateId?: string;
  updatedAt?: string;
}

export const BOT_SOUL_MAX = 20_000;

/** Weekly memory upkeep is opt-in; timestamps are milliseconds since the epoch. */
export interface BotMemoryUpkeepView {
  botId: string;
  on: boolean;
  running: boolean;
  lastAt?: number;
  nextAt?: number;
  result?: "drafted" | "empty" | "failed" | "interrupted";
}

/** The topic every reply carries first: the notebook itself. */
export const BOT_MEMORY_MAIN_TOPIC = "";
/** Where tidy-ups put merged and retired lines; never carried in a reply. */
export const BOT_MEMORY_ARCHIVE_TOPIC = "archive";
export const BOT_MEMORY_TOPIC_MAX = 40;

export interface BotMemoryTopicSummary {
  /** "" is the notebook, "archive" the archive; any other is a topic the user or a tidy-up named. */
  name: string;
  count: number;
}

/** A Bot's memory for its settings, grouped by topic; `omittedIds` are past what a reply carries. */
export interface BotMemoryTopicsView {
  entries: BotMemoryEntry[];
  topics: BotMemoryTopicSummary[];
  omittedIds: string[];
}

/** A move between topics: `entry` as it is after the move. */
export type BotMemoryMoveChange = { op: "move"; entry: BotMemoryEntry; fromTopic: string };
export type BotMemoryHistoryChange = BotMemoryChange | BotMemoryMoveChange;
export type BotMemoryAuthor = "user" | "bot" | "undo" | "tidy-up";

/** One change to a Bot's memory, as its history lists it. */
export interface BotMemoryHistoryRow {
  id: string;
  botId: string;
  at: string;
  author: BotMemoryAuthor;
  conversationId?: string;
  changes: BotMemoryHistoryChange[];
  undoneAt?: string;
}

/** A pull or merge request a finished piece of work links to. */
export interface BotJournalLink {
  kind: "pr" | "mr";
  url: string;
  /** "owner/repo#12" or "group/project!34". */
  ref: string;
}

/** One line in a Bot's journal: a piece of work it finished. */
export interface BotJournalEntry {
  id: string;
  botId: string;
  source: { kind: string; id: string };
  title: string;
  outcome: string;
  links: BotJournalLink[];
  conversationId?: string;
  finishedAt: string;
}

/** One of a Bot's own skills: `skills/<name>/SKILL.md` in its skills folder. */
export interface BotSkillSummary {
  name: string;
  description: string;
  /** Absolute path of its SKILL.md on this Mac. */
  path: string;
  updatedAt: string;
}

export interface BotSkillsView {
  /** The Bot's skills folder on this Mac. */
  folder: string;
  skills: BotSkillSummary[];
}

export const BOT_SKILL_MAX_BYTES = 64 * 1024;
export const BOT_SKILLS_MAX = 50;

/** A tidy-up operation as the review shows it: lines move whole, never reworded. */
export type BotTidyUpOp =
  /** The lines say the same thing: `keep` stays word for word, the others go to the archive. */
  | { op: "merge"; entryIds: string[]; keepId: string }
  /** No longer true, done, or never worth keeping: it goes to the archive. */
  | { op: "retire"; entryId: string; reason: BotTidyUpRetireReason }
  /** Details not needed in every reply move, word for word, to a topic. */
  | { op: "demote"; entryIds: string[]; topic: string };

export type BotTidyUpRetireReason = "stale" | "done" | "wrong" | "not-a-lesson";

/** What a draft read, so applying it can tell a line the user changed since. */
export interface BotTidyUpLine {
  id: string;
  text: string;
  updatedAt: string;
}

export interface BotTidyUpDraft {
  id: string;
  botId: string;
  state: "draft" | "applied" | "discarded";
  ops: BotTidyUpOp[];
  /** Ops the Bot proposed that were left out, and why. */
  skipped: string[];
  /** Every line the ops name, as the draft read it. */
  lines: BotTidyUpLine[];
  createdAt: string;
  /** The history row of the applied tidy-up, for undo. */
  historyId?: string;
}

export type BotTemplateCategory = "coding" | "releases" | "support" | "planning" | "ops" | "personal";

export type BotTemplateConnectorKind = "github" | "gitlab" | "slack" | "discord" | "linear" | "webhook";

export interface BotTemplateScheduleSpec {
  name: BotTemplateText;
  prompt: BotTemplateText;
  kind: "daily" | "interval";
  localTime?: string;
  weekdaysOnly?: boolean;
  intervalMinutes?: number;
}

export interface BotTemplateText {
  "zh-CN": string;
  en: string;
}

export interface BotTemplate {
  id: string;
  category: BotTemplateCategory;
  name: BotTemplateText;
  /** One line: what a Bot made from it does. */
  line: BotTemplateText;
  watches: BotTemplateText;
  does: BotTemplateText;
  reports: BotTemplateText;
  /** What it does in its first chat. */
  firstChat: BotTemplateText;
  /** The animal a new Bot from it wears first, while no other Bot wears it. */
  animal: string;
  skills: readonly string[];
  /** Two lines of what such a Bot reports. */
  example: readonly [BotTemplateText, BotTemplateText];
  /** Optional structured schedule suggestions created disabled by default. */
  schedules?: readonly BotTemplateScheduleSpec[];
  /** Optional repository event triggers for PR/MR & CI automation. */
  repoTriggers?: readonly RepoRuleTrigger[];
  /** Optional connectors this template uses. */
  connectors?: readonly BotTemplateConnectorKind[];
  /** Short human-readable trigger description shown in template details. */
  triggerSummary?: BotTemplateText;
  /** True when the template expects repository/connector setup before running automatically. */
  needsSetup?: boolean;
}

/** What the new-Bot flow suggests from a described purpose. */
export interface BotIdentitySuggestion {
  name: string;
  /** One sentence: what the Bot is for (its list line). */
  purpose: string;
  soul: string;
  /** "brain": the Bot brain wrote it; "draft": made locally because the brain was not available. */
  by: "brain" | "draft";
}

export interface NewBotInput {
  draft: BotDraftInput;
  soul?: string;
  templateId?: string;
  /** Template skills to copy into the new Bot's skills folder; absent copies all of the template's. */
  skills?: string[];
}

export interface NewBotResult {
  bot: BotRecord;
  conversation: BotConversationRecord;
}

export const botCoreChannels = {
  /** `{ botId }` → `BotSoulView`; save `{ botId, text }` → `BotSoulView`. */
  soulGet: "bot-core:soul-get",
  soulSave: "bot-core:soul-save",
  /** `{ botId }` → `BotMemoryTopicsView`. */
  memoryTopics: "bot-core:memory-topics",
  /** `{ botId, id?, text, topic? }` → `BotMemoryEntry`: adds or rewrites one line, in a topic. */
  memorySave: "bot-core:memory-save",
  /** `{ botId, id, topic }` → `BotMemoryEntry`. */
  memoryMove: "bot-core:memory-move",
  /** `{ botId, limit? }` → `BotMemoryHistoryRow[]`, newest first; undo `{ botId, id }` → `{ kept }`. */
  memoryHistory: "bot-core:memory-history",
  memoryHistoryUndo: "bot-core:memory-history-undo",
  /** `{ botId, limit?, before? }` → `BotJournalEntry[]`, newest first. */
  journal: "bot-core:journal",
  /** `{ botId }` → `BotSkillsView`; read `{ botId, name }` → `{ name, text }`; save `{ botId, name, text, previousName? }`; delete `{ botId, name }`; reveal `{ botId }`. */
  skills: "bot-core:skills",
  skillRead: "bot-core:skill-read",
  skillSave: "bot-core:skill-save",
  skillDelete: "bot-core:skill-delete",
  skillsReveal: "bot-core:skills-reveal",
  /** `{ botId }` → the open `BotTidyUpDraft` or null; draft asks the Bot for a new one; apply `{ botId, id, ops? }` (indexes kept); discard `{ botId, id }`. */
  tidyUpGet: "bot-core:tidy-up-get",
  tidyUpDraft: "bot-core:tidy-up-draft",
  tidyUpApply: "bot-core:tidy-up-apply",
  tidyUpDiscard: "bot-core:tidy-up-discard",
  /** `{ botId }` → `BotMemoryUpkeepView`; save `{ botId, on }`. */
  upkeepGet: "bot-core:upkeep-get",
  upkeepSave: "bot-core:upkeep-save",
  /** `BotTemplate[]`. */
  templates: "bot-core:templates",
  /** `{ purpose, templateId? }` → `BotIdentitySuggestion`. */
  suggestIdentity: "bot-core:suggest-identity",
  /** `NewBotInput` → `NewBotResult`. */
  createBot: "bot-core:create-bot",
} as const;
