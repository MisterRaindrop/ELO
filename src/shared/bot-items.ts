// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Bot items ("事项"): what a Bot is doing for the user and what it needs from them. Each item belongs to
// one Bot (its owner) and one of its conversations (a single chat, a group, or a task thread). Core's
// database is the truth; this is the shape the window, the phone and the Bots' tools read.
import type { MessageAttachment } from "./bot-contracts";
import { MAX_ATTACHED_IMAGES } from "./image-limits";

/** Waiting: its work waits on something outside the Bot and the user. Needs you: it waits on the user. */
export const BOT_ITEM_STATUSES = ["planned", "working", "waiting", "needs_you", "done", "canceled"] as const;
export type BotItemStatus = (typeof BOT_ITEM_STATUSES)[number];

export const BOT_ITEM_OPEN_STATUSES: readonly BotItemStatus[] = ["planned", "working", "waiting", "needs_you"];

export function isOpenBotItemStatus(status: BotItemStatus): boolean {
  return BOT_ITEM_OPEN_STATUSES.includes(status);
}

export function isBotItemStatus(value: unknown): value is BotItemStatus {
  return typeof value === "string" && (BOT_ITEM_STATUSES as readonly string[]).includes(value);
}

/**
 * What a Waiting item waits on, by kind: CI, a review, a deploy, or something else. The line beside
 * it says exactly what (one line).
 */
export const BOT_ITEM_WAIT_REASONS = ["ci", "review", "deploy", "other"] as const;
export type BotItemWaitReason = (typeof BOT_ITEM_WAIT_REASONS)[number];

export function isBotItemWaitReason(value: unknown): value is BotItemWaitReason {
  return typeof value === "string" && (BOT_ITEM_WAIT_REASONS as readonly string[]).includes(value);
}

/** Longer text is refused, never cut: details go in a file or a link. */
export const BOT_ITEM_LIMITS = {
  title: 200,
  description: 20_000,
  doneMeans: 2_000,
  text: 8_000,
  /** What a Waiting item waits on: one line. */
  wait: 200,
  links: 50,
  attachments: MAX_ATTACHED_IMAGES,
  eventsPage: 50,
} as const;

/** `execution`: an Agent execution Moshi runs for the Bot (Orca's worker). `task`: a card on the board. */
export const BOT_ITEM_LINK_KINDS = ["execution", "pr", "mr", "url", "file", "task"] as const;
export type BotItemLinkKind = (typeof BOT_ITEM_LINK_KINDS)[number];

export function isBotItemLinkKind(value: unknown): value is BotItemLinkKind {
  return typeof value === "string" && (BOT_ITEM_LINK_KINDS as readonly string[]).includes(value);
}

export type BotItemLinkInput = { kind: BotItemLinkKind; ref: string };

/** A linked execution as the item sees it: `missing` once its record is gone; neither proves success. */
export type BotItemWorkerState = "working" | "waiting" | "completed" | "failed" | "stopped" | "missing";

export function isLiveBotItemWorker(state: BotItemWorkerState): boolean {
  return state === "working" || state === "waiting";
}

export type BotItemLinkView =
  | { kind: "execution"; ref: string; title: string | null; state: BotItemWorkerState }
  /** `ref` is `owner/repo#41`; `url` its web address (GitHub, or the GitHub Enterprise host it came from). */
  | { kind: "pr"; ref: string; url: string; repo: string; number: number }
  /** A GitLab merge request: `group/project!12`. */
  | { kind: "mr"; ref: string; url: string; project: string; number: number }
  | { kind: "url"; ref: string }
  | { kind: "file"; ref: string }
  | { kind: "task"; ref: string; title: string | null; completed: boolean };

/** Who wrote an event: a Bot from one of its conversations, the user (on the Mac or the phone), or Moshi itself. */
export type BotItemActor =
  | { kind: "bot"; botId: string; conversationId: string }
  | { kind: "owner"; device?: "desktop" | "phone" }
  | { kind: "moshi"; why: string };

export const BOT_ITEM_EVENT_KINDS = ["made", "edited", "status", "commented", "linked", "snoozed", "unsnoozed"] as const;
export type BotItemEventKind = (typeof BOT_ITEM_EVENT_KINDS)[number];

export type BotItemEvent = {
  /** `e41`. */
  id: string;
  kind: BotItemEventKind;
  actor: BotItemActor;
  data: Record<string, unknown>;
  at: number;
};

export type BotItemQuickReply = { label: string; detail?: string; recommended: boolean };
/** One question line of a Needs you comment, with its quick replies; `multi` takes several of them. */
export type BotItemDecision = { question: string; replies: BotItemQuickReply[]; multi?: true };

export type BotItemChatKind = "direct" | "group" | "thread";

export type BotItem = {
  uid: string;
  number: number;
  owner: { botId: string; name: string | null };
  title: string;
  description: string | null;
  doneMeans: string | null;
  status: BotItemStatus;
  /** The conversation it belongs to; `gone` once that conversation was deleted. */
  chat: { id: string; kind: BotItemChatKind; title: string | null; gone?: true };
  /** Made by another Bot (or another chat of this one) for its owner. */
  madeBy: { botId: string; name: string | null; conversationId: string } | null;
  /** Needs you: the Bot's comment asking the user, its first line, and its question lines. */
  question: { eventId: string; text: string; gist: string; decisions?: BotItemDecision[] } | null;
  closeNote: string | null;
  /** Waiting: what kind of thing it waits on, the line saying what, and when that was set. */
  wait: { reason: BotItemWaitReason; text: string; at: number } | null;
  links: BotItemLinkView[];
  version: number;
  lastEventId: string;
  /** The newest event anyone but the user made: what the unseen mark compares. */
  othersLastEventId: string;
  /** Hidden from its group until then, keeping its status. Null: not snoozed. */
  snoozedUntil: number | null;
  lastActivityAt: number;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
};

/** Refused writes, by code. */
export const BOT_ITEM_ERROR_CODES = ["not_found", "item_closed", "not_owner", "item_changed", "invalid_argument"] as const;
export type BotItemErrorCode = (typeof BOT_ITEM_ERROR_CODES)[number];

/** How the list and the item show an item's number: `#35`. */
export function formatBotItemNumber(number: number): string {
  return `#${number}`;
}

export function botItemEventId(id: number): string {
  return `e${id}`;
}

/** `e41` or `41`; null for anything else. */
export function parseBotItemEventId(value: string | undefined | null): number | null {
  const match = /^e?(\d+)$/u.exec((value ?? "").trim());
  return match ? Number(match[1]) : null;
}

/** An item a Bot names by number (`12`, `#12`) or by uid. */
export function parseBotItemRef(value: unknown): { number: number } | { uid: string } | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return { number: value };
  if (typeof value !== "string") return null;
  const text = value.trim();
  const match = /^#?(\d{1,9})$/u.exec(text);
  if (match) return { number: Number(match[1]) };
  return /^[A-Za-z0-9-]{8,64}$/u.test(text) ? { uid: text } : null;
}

// ---- Pull requests and merge requests --------------------------------------------------------

/** A GitHub pull request as people write it (`owner/repo#41`) or its web URL, on github.com or an Enterprise host. */
export function parsePullRequestRef(value: string): { repo: string; number: number; url: string } | null {
  const text = value.trim();
  const short = /^([\w.-]+\/[\w.-]+)#(\d{1,9})$/u.exec(text);
  if (short) return { repo: short[1], number: Number(short[2]), url: `https://github.com/${short[1]}/pull/${short[2]}` };
  const url = /^https:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,9})(?:[/?#].*)?$/iu.exec(text);
  if (!url || /gitlab/iu.test(url[1])) return null;
  return { repo: url[2], number: Number(url[3]), url: `https://${url[1]}/${url[2]}/pull/${url[3]}` };
}

/** A GitLab merge request (`group/sub/project!12`, or its web URL). */
export function parseMergeRequestRef(value: string): { project: string; number: number; url: string } | null {
  const text = value.trim();
  const short = /^([\w.-]+(?:\/[\w.-]+)+)!(\d{1,9})$/u.exec(text);
  if (short) return { project: short[1], number: Number(short[2]), url: `https://gitlab.com/${short[1]}/-/merge_requests/${short[2]}` };
  const url = /^https:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([\w.-]+(?:\/[\w.-]+)+)\/-\/merge_requests\/(\d{1,9})(?:[/?#].*)?$/iu.exec(text);
  return url ? { project: url[2], number: Number(url[3]), url: `https://${url[1]}/${url[2]}/-/merge_requests/${url[3]}` } : null;
}

/**
 * A link as a Bot or the user gives it, in its stored spelling: a PR or MR URL is kept as its URL (so
 * an Enterprise host stays known) and a bare `https://` becomes a url link. Null when it is not a link.
 */
export function normalizeBotItemLink(link: { kind?: unknown; ref?: unknown }): BotItemLinkInput | null {
  const ref = typeof link.ref === "string" ? link.ref.trim() : "";
  if (!ref || ref.length > 2_000 || /[\r\n]/u.test(ref)) return null;
  const kind = link.kind;
  if (kind === "pr" || (kind === undefined && parsePullRequestRef(ref))) {
    const pr = parsePullRequestRef(ref);
    return pr ? { kind: "pr", ref: pr.url } : null;
  }
  if (kind === "mr" || (kind === undefined && parseMergeRequestRef(ref))) {
    const mr = parseMergeRequestRef(ref);
    return mr ? { kind: "mr", ref: mr.url } : null;
  }
  if (kind === "url" || kind === undefined) {
    if (!/^https?:\/\/\S+$/iu.test(ref)) return null;
    // A pull request or merge request named as a plain URL is still one.
    const pr = parsePullRequestRef(ref);
    if (pr) return { kind: "pr", ref: pr.url };
    const mr = parseMergeRequestRef(ref);
    return mr ? { kind: "mr", ref: mr.url } : { kind: "url", ref };
  }
  if (kind === "file") return ref.length <= 1_000 ? { kind: "file", ref } : null;
  if (kind === "execution" || kind === "task") return /^[\w:.-]{1,200}$/u.test(ref) ? { kind, ref } : null;
  return null;
}

export function botItemLinkKey(link: BotItemLinkInput): string {
  return `${link.kind}:${link.ref}`;
}

/** A pull request's live state as the host's `gh` read it. */
export type BotItemPullRequestState = {
  url: string;
  number: number;
  title: string;
  state: "open" | "draft" | "merged" | "closed";
  /** The checks rolled up: passing, failing, running, or none reported. */
  checks: "success" | "failure" | "pending" | "none";
  review: "approved" | "changes_requested" | "review_required" | null;
  /** When it was read (ms). */
  checkedAt: number;
};

export type BotItemPullRequestRead =
  | { ok: true; pr: BotItemPullRequestState }
  | { ok: false; reason: "unsupported" | "unavailable"; message: string };

// ---- Snooze, stale ---------------------------------------------------------------------------

/** Snoozed is derived, never a status: an open item whose wake time hasn't come. */
export function isBotItemSnoozed(item: Pick<BotItem, "status" | "snoozedUntil">, now: number): boolean {
  return isOpenBotItemStatus(item.status) && item.snoozedUntil !== null && item.snoozedUntil > now;
}

/** What the row's age, its order and the stale clock count from: its last activity, or the time it came back from a snooze. */
export function botItemActivityAt(item: Pick<BotItem, "lastActivityAt" | "snoozedUntil">, now: number): number {
  return item.snoozedUntil !== null && item.snoozedUntil <= now ? Math.max(item.lastActivityAt, item.snoozedUntil) : item.lastActivityAt;
}

export const BOT_ITEM_DEFAULT_STALE_DAYS = 5;
/** Planned items wait this many times longer before they are stale. */
export const BOT_ITEM_PLANNED_STALE_FACTOR = 3;
const DAY_MS = 24 * 60 * 60_000;

/** An item with a linked execution that may still be working: its In progress glyph spins. */
export function isBotItemLive(item: Pick<BotItem, "links">): boolean {
  return item.links.some((link) => link.kind === "execution" && isLiveBotItemWorker(link.state));
}

/**
 * Stale is derived, never a status: Needs you, or In progress or Waiting with no live execution,
 * untouched for `staleDays`; Planned for three times that. A snoozed item is not stale.
 */
export function isBotItemStale(item: Pick<BotItem, "status" | "lastActivityAt" | "snoozedUntil" | "links">, staleDays: number | null, now: number): boolean {
  if (staleDays === null || isBotItemSnoozed(item, now)) return false;
  const idle = now - botItemActivityAt(item, now);
  switch (item.status) {
    case "needs_you": return idle >= staleDays * DAY_MS;
    case "working":
    case "waiting": return idle >= staleDays * DAY_MS && !isBotItemLive(item);
    case "planned": return idle >= staleDays * BOT_ITEM_PLANNED_STALE_FACTOR * DAY_MS;
    case "done":
    case "canceled": return false;
  }
}

/** The latest a snooze may reach, so a typo can't hide an item for years. */
export const BOT_ITEM_SNOOZE_MAX_MS = 366 * DAY_MS;

export type BotItemSnoozePresetId = "later" | "tomorrow" | "monday" | "week";
export type BotItemSnoozePreset = { id: BotItemSnoozePresetId; at: number; inHours?: number };

const MORNING_HOUR = 9;
const EVENING_HOUR = 18;
const LATER_CUTOFF_HOUR = 17;
const LATER_HOURS = 3;

function atHour(day: Date, hour: number): number {
  const time = new Date(day);
  time.setHours(hour, 0, 0, 0);
  return time.getTime();
}

/** Later today, Tomorrow 9:00, Monday 9:00 (next Monday on a Monday) and In a week, local time. */
export function botItemSnoozePresets(now: number): BotItemSnoozePreset[] {
  const today = new Date(now);
  const later: BotItemSnoozePreset = today.getHours() < LATER_CUTOFF_HOUR
    ? { id: "later", at: atHour(today, EVENING_HOUR) }
    : { id: "later", at: atHour(today, today.getHours() + LATER_HOURS + (today.getMinutes() > 0 ? 1 : 0)), inHours: LATER_HOURS };
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  const monday = new Date(today);
  monday.setDate(today.getDate() + ((8 - today.getDay()) % 7 || 7));
  const week = new Date(today);
  week.setDate(today.getDate() + 7);
  const inAWeek = atHour(week, MORNING_HOUR);
  const presets: BotItemSnoozePreset[] = [later, { id: "tomorrow", at: atHour(tomorrow, MORNING_HOUR) }, { id: "monday", at: atHour(monday, MORNING_HOUR) }];
  // On a Monday, Monday and In a week land on the same morning: only In a week stays.
  return [...presets.filter((preset) => preset.at !== inAWeek), { id: "week", at: inAWeek }];
}

// ---- Asks: several questions, quick replies --------------------------------------------------

export const BOT_ITEM_ASK_LIMITS = { questions: 5, options: 8, prompt: 500, label: 150, detail: 500 } as const;

/** A Bot's Needs you question: its own words (`context`) and up to five decisions, each with quick replies. */
export type BotItemAsk = {
  context?: string;
  questions: Array<{ prompt: string; options: Array<{ label: string; detail?: string }>; recommended?: number; multi?: boolean }>;
};

/** Checks and trims an ask a Bot sent; throws a plain message for the Bot when it is malformed. */
export function parseBotItemAsk(value: unknown): BotItemAsk {
  const fail = (message: string): never => { throw new Error(message); };
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("ask must be an object with questions.");
  const record = value as Record<string, unknown>;
  const L = BOT_ITEM_ASK_LIMITS;
  const context = typeof record.context === "string" ? record.context.trim() : undefined;
  if (context !== undefined && context.length > BOT_ITEM_LIMITS.text) fail(`ask.context is longer than ${BOT_ITEM_LIMITS.text} characters.`);
  if (!Array.isArray(record.questions) || record.questions.length === 0) fail("An ask needs at least one question.");
  const list = record.questions as unknown[];
  if (list.length > L.questions) fail(`An ask takes up to ${L.questions} questions.`);
  const questions = list.map((entry) => {
    const question = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const prompt = typeof question.prompt === "string" ? question.prompt.trim() : "";
    if (!prompt) fail("Each question needs its prompt.");
    if (prompt.length > L.prompt) fail(`A question is longer than ${L.prompt} characters.`);
    const options = (Array.isArray(question.options) ? question.options : []).map((raw) => {
      const option = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const label = typeof option.label === "string" ? option.label.trim() : "";
      if (!label) fail("Each option needs its label.");
      if (label.length > L.label) fail(`An option label is longer than ${L.label} characters.`);
      const detail = typeof option.detail === "string" && option.detail.trim() ? option.detail.trim().slice(0, L.detail) : undefined;
      return { label, ...(detail ? { detail } : {}) };
    });
    if (options.length > L.options) fail(`A question takes up to ${L.options} options.`);
    if (new Set(options.map((option) => option.label)).size !== options.length) fail("Each option of a question needs its own label.");
    const recommended = typeof question.recommended === "number" && Number.isInteger(question.recommended) && question.recommended >= 0 && question.recommended < options.length
      ? question.recommended : undefined;
    return { prompt, options, ...(recommended !== undefined ? { recommended } : {}), ...(question.multi === true && options.length > 1 ? { multi: true } : {}) };
  });
  if (new Set(questions.map((question) => question.prompt)).size !== questions.length) fail("Each question needs its own prompt.");
  return { ...(context ? { context } : {}), questions };
}

/** The ask a stored question event carries, or null. */
export function botItemAskOf(data: Record<string, unknown>): BotItemAsk | null {
  try {
    return data.ask ? parseBotItemAsk(data.ask) : null;
  } catch {
    return null;
  }
}

/** A question's first line as plain words, for a one-line row: no Markdown marks. */
export function botItemQuestionLine(text: string): string {
  const first = text.split("\n").find((line) => line.trim().length > 0) ?? "";
  return first
    .trim()
    .replace(/^(#{1,6}|>|[-*+]|\d+[.)])\s+/u, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/(\*\*|__)(.+?)\1/gu, "$2")
    .replace(/`([^`]*)`/gu, "$1")
    .trim();
}

/** The ask as plain text: what readers without the ask (and the Bot's own record) show. */
export function botItemAskText(ask: BotItemAsk): string {
  const decisions = ask.questions.map((question, index) => {
    const head = ask.questions.length > 1 ? `${index + 1}. ${question.prompt}` : question.prompt;
    const options = question.options.map((option, at) => `   - ${option.label}${question.recommended === at ? "（推荐）" : ""}${option.detail ? `：${option.detail}` : ""}`);
    return [head, ...options].join("\n");
  });
  return [ask.context?.trim(), ...decisions].filter(Boolean).join("\n\n");
}

export type BotItemQuestionShape = { body: string; decisions: BotItemDecision[] };

/** How a question comment reads: its body, then each question line with its quick replies. */
export function botItemQuestionShape(data: Record<string, unknown>): BotItemQuestionShape {
  const ask = botItemAskOf(data);
  if (!ask) return { body: typeof data.text === "string" ? data.text : "", decisions: [] };
  return {
    body: ask.context ?? "",
    decisions: ask.questions.map((question) => ({
      question: question.prompt,
      replies: question.options.map((option, index) => ({ label: option.label, ...(option.detail ? { detail: option.detail } : {}), recommended: question.recommended === index })),
      ...(question.multi ? { multi: true as const } : {}),
    })),
  };
}

/** The open question as views get it with the item: its words, its gist and its question lines. */
export function botItemQuestionView(eventId: string, data: Record<string, unknown>): NonNullable<BotItem["question"]> {
  const shape = botItemQuestionShape(data);
  const text = typeof data.text === "string" ? data.text : "";
  return {
    eventId,
    text,
    gist: botItemQuestionLine(shape.body || shape.decisions[0]?.question || text),
    ...(shape.decisions.length > 0 ? { decisions: shape.decisions } : {}),
  };
}

/** What a quick reply posts: its label, or with several questions, which one it answers too. */
export function botItemQuickReplyText(shape: BotItemQuestionShape, decision: BotItemDecision, label: string): string {
  return shape.decisions.length > 1 ? `${botItemQuestionLine(decision.question)} → ${label}` : label;
}

/** One comment for a set of answers: a line per answered question, in the ask's order. */
export function botItemAnswersText(shape: BotItemQuestionShape, answers: readonly (string | null)[]): string {
  return shape.decisions.flatMap((decision, index) => {
    const words = answers[index]?.replace(/\s+/gu, " ").trim();
    return words ? [botItemQuickReplyText(shape, decision, words)] : [];
  }).join("\n");
}

/** Per question line, the answer a comment names for it ("Question → answer"), else null. */
export function botItemNamedAnswers(shape: BotItemQuestionShape, text: string): (string | null)[] {
  const heads = shape.decisions.map((decision) => `${botItemQuestionLine(decision.question)} →`);
  const answers: (string | null)[] = shape.decisions.map(() => null);
  for (const line of text.split("\n").map((entry) => entry.trim())) {
    let best = -1;
    heads.forEach((head, index) => {
      if (line.startsWith(head) && answers[index] === null && (best === -1 || head.length > heads[best].length)) best = index;
    });
    if (best !== -1) answers[best] = line.slice(heads[best].length).trim() || null;
  }
  return answers;
}

// ---- Comments ---------------------------------------------------------------------------------

/** A comment's attachments (pasted images by stored id, text files, board tasks), as messages carry them. */
export function botItemCommentAttachments(data: Record<string, unknown>): MessageAttachment[] {
  if (!Array.isArray(data.attachments)) return [];
  return data.attachments.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as Record<string, unknown>;
    const kind = record.kind;
    if ((kind !== "image" && kind !== "file" && kind !== "task" && kind !== "host") || typeof record.id !== "string" || typeof record.label !== "string") return [];
    return [{ kind, id: record.id, label: record.label, ...(typeof record.context === "string" ? { context: record.context } : {}) }];
  });
}

// ---- Groups and filters -----------------------------------------------------------------------

/** Rows a group shows before "Show N more". */
export const BOT_ITEM_GROUP_ROWS = 5;
export const BOT_ITEM_GROUP_IDS = ["needs_you", "working", "waiting", "planned", "snoozed", "stale", "closed"] as const;
export type BotItemGroupId = (typeof BOT_ITEM_GROUP_IDS)[number];
/** Groups that start folded; the rest start open. */
export const BOT_ITEM_GROUPS_FOLDED_BY_DEFAULT: ReadonlySet<BotItemGroupId> = new Set(["planned", "snoozed", "stale", "closed"]);
export type BotItemGroups = Record<BotItemGroupId, BotItem[]>;

/** These conversations' items and these Bots' (null: all), and only what needs the user. */
export type BotItemFilter = { conversationIds: readonly string[] | null; botIds: readonly string[] | null; needsYou: boolean };
export const BOT_ITEM_NO_FILTER: BotItemFilter = { conversationIds: null, botIds: null, needsYou: false };

export function isBotItemFilterOn(filter: BotItemFilter): boolean {
  return filter.conversationIds !== null || filter.botIds !== null || filter.needsYou;
}

/** Changed by anyone but the user since the user last opened the items of this Bot. */
export function isBotItemUnseen(item: Pick<BotItem, "othersLastEventId">, seenEventId: string): boolean {
  return (parseBotItemEventId(item.othersLastEventId) ?? 0) > (parseBotItemEventId(seenEventId) ?? 0);
}

export function botItemGroupOf(item: BotItem, staleDays: number | null, now: number): BotItemGroupId {
  if (!isOpenBotItemStatus(item.status)) return "closed";
  if (isBotItemSnoozed(item, now)) return "snoozed";
  return isBotItemStale(item, staleDays, now) ? "stale" : item.status as BotItemGroupId;
}

export function filterBotItems(items: readonly BotItem[], filter: BotItemFilter): BotItem[] {
  return items.filter((item) =>
    (filter.conversationIds === null || filter.conversationIds.includes(item.chat.id))
    && (filter.botIds === null || filter.botIds.includes(item.owner.botId))
    && (!filter.needsYou || item.status === "needs_you"));
}

/** Rows changed since the user last looked come first, then the latest change; Snoozed soonest back first; Closed newest closed first. */
export function groupBotItems(items: readonly BotItem[], staleDays: number | null, now: number, seenEventId: string): BotItemGroups {
  const groups: BotItemGroups = { needs_you: [], working: [], waiting: [], planned: [], snoozed: [], stale: [], closed: [] };
  for (const item of items) groups[botItemGroupOf(item, staleDays, now)].push(item);
  const unseen = (item: BotItem): number => Number(isBotItemUnseen(item, seenEventId));
  const activity = (item: BotItem): number => botItemActivityAt(item, now);
  for (const [id, rows] of Object.entries(groups) as Array<[BotItemGroupId, BotItem[]]>) {
    rows.sort(id === "snoozed"
      ? (a, b) => (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0) || b.number - a.number
      : id === "closed"
        ? (a, b) => (b.closedAt ?? b.lastActivityAt) - (a.closedAt ?? a.lastActivityAt) || b.number - a.number
        : (a, b) => unseen(b) - unseen(a) || activity(b) - activity(a) || b.number - a.number);
  }
  return groups;
}

/** The badge: items in Needs you that aren't stale or snoozed. */
export function botItemsNeedingUser(items: readonly BotItem[], staleDays: number | null, now: number): number {
  return items.filter((item) => botItemGroupOf(item, staleDays, now) === "needs_you").length;
}

// ---- Wire --------------------------------------------------------------------------------------

export type BotItemsListRead = {
  items: BotItem[];
  /** Desktop completions still awaiting the user's board decision. */
  boardCompletions?: BotItemBoardCompletion[];
  /** Per Bot, the newest event the user had seen when they last opened its items. */
  seen: Record<string, string>;
};

export type BotItemBoardCompletion = {
  eventId: string;
  uid: string;
  taskId: string;
  title: string;
  botId: string;
  conversationId: string;
  number: number;
  at: number;
  source: "inline" | "activity";
};

export const boardCompletionCopy = {
  "zh-CN": {
    question: (title: string) => `关联的看板任务「${title}」也标成完成？`,
    markDone: "标成完成", notNow: "不用", unavailable: "看板暂时不可用，请稍后再试。", invalidDecision: "无效的看板完成选项。",
  },
  en: {
    question: (title: string) => `Also mark the linked board task "${title}" as done?`,
    markDone: "Mark done", notNow: "Not now", unavailable: "Board unavailable. Try again later.", invalidDecision: "Invalid board completion decision.",
  },
} as const;

export type BotItemShowRead = {
  item: BotItem;
  events: BotItemEvent[];
  /** Pass as `before` to read the page of events before these. */
  earlierCursor?: string;
};

/** What the owner's comment carries besides its words. */
export type BotItemOwnerCommentInput = {
  uid: string;
  text: string;
  attachments?: MessageAttachment[];
  /** The question event a reply answers: refused once the Bot is asking another. */
  answers?: string;
  /** A comment of its own: a Needs you item keeps waiting on its question. */
  plain?: boolean;
  /** The sender's id for this comment; sent again, it returns the comment already made. */
  requestId?: string;
};

export type BotItemOwnerStatusInput = {
  uids: string[];
  to: BotItemStatus;
  /** With Canceled, which needs it. */
  reason?: string;
  /** With Waiting, which needs both. */
  waitReason?: BotItemWaitReason;
  note?: string;
};

export type BotItemOwnerSnoozeInput = {
  /** Each item with the newest event by anyone but the user that the user's view showed. */
  items: Array<{ uid: string; othersLastEventId: string }>;
  /** Null brings the items back. */
  until: number | null;
};

export const botItemChannels = {
  /** `{ botIds }` → `BotItemsListRead`, open items and the latest closed ones. */
  list: "bot-items:list",
  /** `{ uid, before? }` → `BotItemShowRead`. */
  show: "bot-items:show",
  comment: "bot-items:comment",
  status: "bot-items:status",
  snooze: "bot-items:snooze",
  /** `{ uid }`: the user opened an item; `{ botId }`: the user saw this Bot's list. */
  seen: "bot-items:seen",
  /** `{ url }` → `BotItemPullRequestRead`: a linked PR's live state through the host's gh (read only). */
  pullRequest: "bot-items:pull-request",
  /** Everything waiting on the user from Bots: `NeedsYouRow[]` (see shared/needs-you). */
  needsYou: "bot-items:needs-you",
  /** `{ eventId, taskId, markDone, language? }`: answer a pending linked-board confirmation. */
  boardAnswer: "bot-items:board-answer",
} as const;

// ---- Names -------------------------------------------------------------------------------------

type ItemLanguage = "zh-CN" | "en";

const STATUS_NAMES: Record<ItemLanguage, Record<BotItemStatus, string>> = {
  "zh-CN": { planned: "计划中", working: "进行中", waiting: "等待中", needs_you: "等你处理", done: "已完成", canceled: "已取消" },
  en: { planned: "Planned", working: "In progress", waiting: "Waiting", needs_you: "Needs you", done: "Done", canceled: "Canceled" },
};

const GROUP_NAMES: Record<ItemLanguage, Record<"snoozed" | "stale" | "closed", string>> = {
  "zh-CN": { snoozed: "已推迟", stale: "搁置", closed: "已关闭" },
  en: { snoozed: "Snoozed", stale: "Stale", closed: "Closed" },
};

const WAIT_REASON_NAMES: Record<ItemLanguage, Record<BotItemWaitReason, string>> = {
  "zh-CN": { ci: "CI", review: "评审", deploy: "部署", other: "其他" },
  en: { ci: "CI", review: "Review", deploy: "Deploy", other: "Other" },
};

/** An item status as people read it; the window, the phone and the Bot's notes all say it here. */
export function botItemStatusName(status: BotItemStatus, language: ItemLanguage = "zh-CN"): string {
  return STATUS_NAMES[language][status];
}

/** A group's title: a status's name, or Snoozed, Stale or Closed. */
export function botItemGroupName(id: BotItemGroupId, language: ItemLanguage = "zh-CN"): string {
  return id === "snoozed" || id === "stale" || id === "closed" ? GROUP_NAMES[language][id] : STATUS_NAMES[language][id];
}

export function botItemWaitReasonName(reason: BotItemWaitReason, language: ItemLanguage = "zh-CN"): string {
  return WAIT_REASON_NAMES[language][reason];
}
