import { describe, expect, it } from "vitest";
import {
  DEFAULT_BOT_SIDEBAR_VIEW,
  arrangeBotSidebarEntries,
  countActiveBotSidebarFilters,
  matchBotSearchText,
  moveInOrder,
  normalizeBotSidebarView,
  searchBotSidebar,
  type ArrangedEntry,
} from "./bot-sidebar-view";

const entry = (id: string, name: string, overrides: Partial<ArrangedEntry> = {}): ArrangedEntry => ({ id, name, kind: "direct", needsYou: false, busy: false, activityAt: 0, ...overrides });
const entries = [
  entry("a", "发布检查", { activityAt: 30 }),
  entry("b", "Code Reviewer", { activityAt: 10, needsYou: true, busy: true }),
  entry("c", "群聊", { kind: "group", activityAt: 20, busy: true }),
];
const ids = (list: readonly ArrangedEntry[]) => list.map((item) => item.id);

describe("Bot sidebar arrangement", () => {
  it("orders by recent activity, needs-you first, name, or by hand with new chats on top", () => {
    expect(ids(arrangeBotSidebarEntries(entries, DEFAULT_BOT_SIDEBAR_VIEW))).toEqual(["a", "c", "b"]);
    expect(ids(arrangeBotSidebarEntries(entries, { ...DEFAULT_BOT_SIDEBAR_VIEW, sortBy: "smart" }))).toEqual(["b", "a", "c"]);
    const latin = [entry("x", "zeta"), entry("y", "Alpha"), entry("z", "beta")];
    expect(ids(arrangeBotSidebarEntries(latin, { ...DEFAULT_BOT_SIDEBAR_VIEW, sortBy: "name" }))).toEqual(["y", "z", "x"]);
    expect(ids(arrangeBotSidebarEntries(entries, { ...DEFAULT_BOT_SIDEBAR_VIEW, sortBy: "manual", order: ["b", "a"] }))).toEqual(["c", "b", "a"]);
  });

  it("leaves out group chats or idle chats when asked, and counts those filters", () => {
    expect(ids(arrangeBotSidebarEntries(entries, { ...DEFAULT_BOT_SIDEBAR_VIEW, hideGroups: true }))).toEqual(["a", "b"]);
    expect(ids(arrangeBotSidebarEntries(entries, { ...DEFAULT_BOT_SIDEBAR_VIEW, hideIdle: true }))).toEqual(["c", "b"]);
    expect(countActiveBotSidebarFilters({ ...DEFAULT_BOT_SIDEBAR_VIEW, hideGroups: true, hideIdle: true })).toBe(2);
  });

  it("moves a chat up, down or to the top of the list as shown", () => {
    expect(moveInOrder(["a", "b", "c"], "c", "up")).toEqual(["a", "c", "b"]);
    expect(moveInOrder(["a", "b", "c"], "a", "down")).toEqual(["b", "a", "c"]);
    expect(moveInOrder(["a", "b", "c"], "c", "top")).toEqual(["c", "a", "b"]);
    expect(moveInOrder(["a", "b"], "z", "top")).toEqual(["a", "b"]);
  });

  it("reads saved options forgivingly", () => {
    expect(normalizeBotSidebarView({ sortBy: "smart", hideGroups: true, order: ["x", 3, "x", "y"] })).toEqual({ sortBy: "smart", hideGroups: true, hideIdle: false, order: ["x", "y"] });
    expect(normalizeBotSidebarView({ sortBy: "drag" })).toEqual(DEFAULT_BOT_SIDEBAR_VIEW);
  });
});

describe("Bot sidebar search", () => {
  it("matches case and accents away, as a phrase or by word starts in any order", () => {
    expect(matchBotSearchText("Code Reviewer", "review")).toEqual([{ start: 5, end: 11 }]);
    expect(matchBotSearchText("Café Bot", "cafe")).toEqual([{ start: 0, end: 4 }]);
    expect(matchBotSearchText("Eng - Reviewer", "rev eng")).toEqual([{ start: 0, end: 3 }, { start: 6, end: 9 }]);
    expect(matchBotSearchText("发布检查", "检查")).toEqual([{ start: 2, end: 4 }]);
    expect(matchBotSearchText("Code Reviewer", "reveiw")).toBeNull();
    expect(matchBotSearchText("anything", "  ")).toBeNull();
  });

  it("lists name matches before purpose-only matches", () => {
    const found = searchBotSidebar(entries, "检查", (item) => (item.id === "b" ? ["负责发布前检查 PR"] : []));
    expect(found.map((match) => [match.entry.id, match.purpose?.text ?? null])).toEqual([["a", null], ["b", "负责发布前检查 PR"]]);
  });
});
