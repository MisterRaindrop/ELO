// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The Bot group's options in the sidebar: how its chats are ordered and what it leaves out, and its
// search. Kept per window in local storage; nothing here is Bot data.

export const BOT_SIDEBAR_SORT_CHOICES = ["recent", "smart", "name", "manual"] as const;
export type BotSidebarSortBy = (typeof BOT_SIDEBAR_SORT_CHOICES)[number];

export type BotSidebarView = {
  sortBy: BotSidebarSortBy;
  /** Group chats drop off the list. */
  hideGroups: boolean;
  /** Chats with nothing running, waiting or replying drop off the list. */
  hideIdle: boolean;
  /** Manual order: chat ids, top first; a chat not in it goes on top. */
  order: string[];
};

export const DEFAULT_BOT_SIDEBAR_VIEW: BotSidebarView = { sortBy: "recent", hideGroups: false, hideIdle: false, order: [] };

const STORAGE_KEY = "moshi-hub.bot-sidebar-view";
const ORDER_MAX = 500;

/** Saved options, any missing or unknown field at its default. */
export function normalizeBotSidebarView(value: unknown): BotSidebarView {
  const saved = typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const sortBy = BOT_SIDEBAR_SORT_CHOICES.find((choice) => choice === saved.sortBy) ?? DEFAULT_BOT_SIDEBAR_VIEW.sortBy;
  const order = Array.isArray(saved.order) ? [...new Set(saved.order.filter((id): id is string => typeof id === "string" && id.length <= 300))].slice(0, ORDER_MAX) : [];
  return { sortBy, hideGroups: saved.hideGroups === true, hideIdle: saved.hideIdle === true, order };
}

export function readBotSidebarView(): BotSidebarView {
  try {
    const getItem = window.localStorage?.getItem;
    if (typeof getItem !== "function") return DEFAULT_BOT_SIDEBAR_VIEW;
    return normalizeBotSidebarView(JSON.parse(getItem.call(window.localStorage, STORAGE_KEY) ?? "null"));
  } catch {
    return DEFAULT_BOT_SIDEBAR_VIEW;
  }
}

export function writeBotSidebarView(view: BotSidebarView): void {
  try {
    const setItem = window.localStorage?.setItem;
    if (typeof setItem === "function") setItem.call(window.localStorage, STORAGE_KEY, JSON.stringify(view));
  } catch {
    // The options still apply in this window.
  }
}

/** How many filters differ from the default, for the button's badge. */
export function countActiveBotSidebarFilters(view: BotSidebarView): number {
  return Number(view.hideGroups) + Number(view.hideIdle);
}

export type ArrangedEntry = {
  id: string;
  name: string;
  kind: "direct" | "group";
  /** It, or work in it, waits on the user. */
  needsYou: boolean;
  /** Something runs, waits or replies in it. */
  busy: boolean;
  /** Its newest activity (ms); 0 when never active. */
  activityAt: number;
};

/** The list as the options show it; entries come in the stored order, which breaks ties. */
export function arrangeBotSidebarEntries<E extends ArrangedEntry>(entries: readonly E[], view: BotSidebarView): E[] {
  const shown = entries.filter((entry) => !(view.hideGroups && entry.kind === "group") && !(view.hideIdle && !entry.busy && !entry.needsYou));
  const indexed = shown.map((entry, index) => ({ entry, index }));
  if (view.sortBy === "manual") {
    const position = new Map(view.order.map((id, index) => [id, index]));
    // A chat the order does not know yet goes on top, newest first.
    return indexed.sort((a, b) => {
      const left = position.get(a.entry.id);
      const right = position.get(b.entry.id);
      if (left === undefined && right === undefined) return b.entry.activityAt - a.entry.activityAt || a.index - b.index;
      if (left === undefined) return -1;
      if (right === undefined) return 1;
      return left - right;
    }).map(({ entry }) => entry);
  }
  if (view.sortBy === "name") {
    const collator = new Intl.Collator(undefined, { sensitivity: "base" });
    return indexed.sort((a, b) => collator.compare(a.entry.name, b.entry.name) || a.index - b.index).map(({ entry }) => entry);
  }
  return indexed.sort((a, b) => (view.sortBy === "smart" ? Number(b.entry.needsYou) - Number(a.entry.needsYou) : 0)
    || b.entry.activityAt - a.entry.activityAt || a.index - b.index).map(({ entry }) => entry);
}

/** The manual order after moving one chat up, down or to the top of the list as shown. */
export function moveInOrder(shownIds: readonly string[], id: string, to: "up" | "down" | "top"): string[] {
  const ids = [...shownIds];
  const from = ids.indexOf(id);
  if (from === -1) return ids;
  const target = to === "top" ? 0 : to === "up" ? Math.max(0, from - 1) : Math.min(ids.length - 1, from + 1);
  ids.splice(from, 1);
  ids.splice(target, 0, id);
  return ids.slice(0, ORDER_MAX);
}

// ---- Search ---------------------------------------------------------------------------------
// A chat matches by its name, a Bot's single chat also by the Bot's purpose. Case- and accent-
// insensitive substring or word-prefix matching, with no typo tolerance: in a filter that hides
// everything else, a near-miss reads as a wrong result.

export type BotSearchRange = { start: number; end: number };

const COMBINING_MARKS = /\p{M}/gu;
const WORD = /[\p{L}\p{N}]+/gu;

/** Folds case and accents one character at a time, keeping where each came from. */
function fold(text: string): { folded: string; starts: number[]; ends: number[] } {
  let folded = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let index = 0;
  for (const char of text) {
    const chunk = char.normalize("NFD").replace(COMBINING_MARKS, "").toLowerCase();
    for (let unit = 0; unit < chunk.length; unit += 1) {
      starts.push(index);
      ends.push(index + char.length);
    }
    folded += chunk;
    index += char.length;
  }
  return { folded, starts, ends };
}

function mergeRanges(ranges: readonly BotSearchRange[]): BotSearchRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: BotSearchRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

/** Where `query` matches `text`, in `text`'s own offsets; null when it doesn't. */
export function matchBotSearchText(text: string, query: string): BotSearchRange[] | null {
  const phrase = fold(query.trim()).folded;
  if (!phrase) return null;
  const source = fold(text);
  const range = (start: number, length: number): BotSearchRange => ({ start: source.starts[start]!, end: source.ends[start + length - 1]! });
  const at = source.folded.indexOf(phrase);
  if (at !== -1) return [range(at, phrase.length)];
  const tokens = phrase.split(/\s+/u).filter(Boolean);
  if (tokens.length < 2) return null;
  // Every word of the query starts a word of the text, in any order: "rev eng" finds "Eng - Reviewer".
  const wordStarts = [...source.folded.matchAll(WORD)].map((match) => match.index ?? 0);
  const ranges: BotSearchRange[] = [];
  for (const token of tokens) {
    const start = wordStarts.find((wordStart) => source.folded.startsWith(token, wordStart));
    if (start === undefined) return null;
    ranges.push(range(start, token.length));
  }
  return mergeRanges(ranges);
}

export type BotSearchMatch<E> = {
  entry: E;
  /** Marks in the name; empty when only the purpose matched. */
  nameRanges: BotSearchRange[];
  /** Set when the purpose (or a member's name) matched and the chat's name didn't. */
  purpose: { text: string; ranges: BotSearchRange[] } | null;
};

/** Name matches, then purpose-only matches, each in the list's own order. */
export function searchBotSidebar<E extends { id: string; name: string }>(entries: readonly E[], query: string, purposeOf: (entry: E) => readonly string[]): BotSearchMatch<E>[] {
  const byName: BotSearchMatch<E>[] = [];
  const byPurpose: BotSearchMatch<E>[] = [];
  for (const entry of entries) {
    const nameRanges = matchBotSearchText(entry.name, query);
    if (nameRanges) {
      byName.push({ entry, nameRanges, purpose: null });
      continue;
    }
    for (const text of purposeOf(entry)) {
      const ranges = matchBotSearchText(text, query);
      if (ranges) {
        byPurpose.push({ entry, nameRanges: [], purpose: { text, ranges } });
        break;
      }
    }
  }
  return [...byName, ...byPurpose];
}
