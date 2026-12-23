import { describe, expect, it } from "vitest";
import type { SessionRecord } from "../../../shared/contracts";
import type { StructuredChatSummary } from "../../../shared/structured-chat";
import { moveKey, sidebarItems } from "./sidebar-order";

describe("mixed sidebar order", () => {
  it("interleaves sessions and chats, ignores stale/duplicate entries and appends new items", () => {
    const sessions = [{ id: "a" }, { id: "b" }, { id: "new" }] as SessionRecord[];
    const chats = [{ id: "a" }, { id: "new" }] as StructuredChatSummary[];
    expect(sidebarItems(sessions, chats, ["chat:a", "session:b", "gone", "chat:a", "session:a"]).map((item) => item.key))
      .toEqual(["chat:a", "session:b", "session:a", "session:new", "chat:new"]);
  });
  it("moves before and after peers, including newly filed items", () => {
    expect(moveKey(["a", "b", "c"], "c", "a", "before")).toEqual(["c", "a", "b"]);
    expect(moveKey(["a", "b", "c"], "a", "b", "after")).toEqual(["b", "a", "c"]);
    expect(moveKey(["a", "b"], "new", "b", "after")).toEqual(["a", "b", "new"]);
    expect(moveKey(["a", "b"], "a", "gone", "before")).toEqual(["a", "b"]);
  });
});
