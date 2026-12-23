import type { BotItem } from "./bot-items";

/** An item as a list read gives it, for tests: In progress, owned by b1 in c1. */
export function botItemFixture(overrides: Partial<BotItem> = {}): BotItem {
  return {
    uid: "u1", number: 1, owner: { botId: "b1", name: "小助手" }, title: "事项", description: null, doneMeans: null, status: "working",
    chat: { id: "c1", kind: "direct", title: "小助手" }, madeBy: null, question: null, closeNote: null, wait: null, links: [],
    version: 1, lastEventId: "e1", othersLastEventId: "e1", snoozedUntil: null, lastActivityAt: 0, createdAt: 0, updatedAt: 0, closedAt: null,
    ...overrides,
  };
}
