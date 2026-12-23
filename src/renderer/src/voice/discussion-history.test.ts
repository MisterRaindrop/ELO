import { describe, expect, it } from "vitest";
import type { VoiceDiscussion, VoiceMessage } from "../../../shared/voice";
import { withEarlierSessionHistory } from "./discussion-history";

const message = (id: string, text: string, timestamp: number): VoiceMessage => ({
  id, text, timestamp, role: "user", origin: "voice",
});
const discussion = (id: string, hostId: string, sessionId: string, at: number, messages: VoiceMessage[]): VoiceDiscussion => ({
  id, title: id, messages, draft: "", updatedAt: new Date(at).toISOString(),
  context: { mode: "work", capturedAt: new Date(at).toISOString(), terminalSnapshot: "", source: {
    hostId, sessionId, hostName: "host", sessionName: "session", agent: "tmux",
  } },
});

describe("earlier Session discussions", () => {
  it("includes saved earlier speech while keeping the current question last", () => {
    const old = discussion("old", "host", "one", 100, [message("m1", "讨论 DataFusion 架构", 100)]);
    const current = discussion("current", "host", "one", 200, [message("m2", "之前聊过什么？", 200)]);
    const result = withEarlierSessionHistory(current, current.messages, [current, old]);
    expect(result[0].text).toContain("讨论 DataFusion 架构");
    expect(result.at(-1)?.text).toBe("之前聊过什么？");
  });

  it("does not mix another Session or a later conversation into history", () => {
    const current = discussion("current", "host", "one", 200, [message("m2", "继续", 200)]);
    const unrelated = discussion("other", "host", "two", 100, [message("m1", "其他任务", 100)]);
    const later = discussion("later", "host", "one", 300, [message("m3", "未来讨论", 300)]);
    expect(withEarlierSessionHistory(current, current.messages, [current, unrelated, later])).toEqual(current.messages);
  });
});
