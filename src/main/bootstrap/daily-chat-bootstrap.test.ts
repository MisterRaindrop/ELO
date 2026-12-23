import { describe, expect, it } from "vitest";
import { dailyChatHistoryCursor } from "./daily-chat-bootstrap";

describe("dailyChatHistoryCursor", () => {
  const before = { identity: "history-file", start: 42 };

  it("returns an empty cursor for the newest page", () => {
    expect(dailyChatHistoryCursor()).toEqual({});
  });

  it.each([{ before }, { beforeEventId: "event-4" }, { before, beforeEventId: "event-4" }])(
    "preserves byte and event boundaries in %j",
    (cursor) => {
      expect(dailyChatHistoryCursor(JSON.stringify(cursor))).toEqual(cursor);
    },
  );

  it.each([
    null,
    {},
    { before: null, beforeEventId: "event-4" },
    { before: { identity: "", start: 1 } },
    { before: { identity: "history-file", start: 0 } },
    { before: { identity: "history-file", start: 1.5 } },
    { before: { identity: "history-file", start: Number.MAX_SAFE_INTEGER + 1 } },
    { before, beforeEventId: "" },
    { before, beforeEventId: 5 },
  ])("rejects an invalid cursor %j", (cursor) => {
    expect(() => dailyChatHistoryCursor(JSON.stringify(cursor))).toThrow("历史游标无效。");
  });

  it("preserves the parse error for malformed JSON", () => {
    expect(() => dailyChatHistoryCursor("{")).toThrow(SyntaxError);
  });
});
