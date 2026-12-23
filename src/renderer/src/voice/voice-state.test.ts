// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendTranscript, loadVoiceAppearance, saveVoiceAppearance, defaultVoiceAppearance } from "./voice-state";

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
});
afterEach(() => vi.unstubAllGlobals());
describe("voice timeline and appearance", () => {
  it("keeps overlapping speakers separate and preserves spaces and repeated words", () => {
    let messages = appendTranscript([], { role: "user", delta: "hello ", startMs: 0, endMs: 300 }, "one", 1000);
    messages = appendTranscript(messages, { role: "assistant", delta: "嗯", startMs: 100, endMs: 250 }, "one", 1000);
    messages = appendTranscript(messages, { role: "user", delta: "hello", startMs: 350, endMs: 500 }, "one", 1000);
    expect(messages.map((message) => message.text)).toEqual(["hello hello", "嗯"]);
    messages = appendTranscript(messages, { role: "user", delta: "new call", startMs: 0, endMs: 100 }, "two", 3000);
    expect(messages).toHaveLength(3);
  });
  it("replaces canonical item snapshots in place through empty, incremental and corrected final text", () => {
    const initial = { role: "assistant" as const, itemId: "answer-1", delta: "", text: "", startMs: 100, endMs: 100 };
    let messages = appendTranscript([], initial, "call-one", 1000);
    expect(messages).toEqual([]);
    messages = appendTranscript(messages, { ...initial, text: "先读", endMs: 200 }, "call-one", 1000);
    const firstSnapshot = messages;
    messages = appendTranscript(messages, { role: "user", itemId: "interrupt", delta: "", text: "哪个文件？", startMs: 250, endMs: 300 }, "call-one", 1000);
    messages = appendTranscript(messages, { ...initial, text: "先读入口函数", endMs: 400 }, "call-one", 1000);
    messages = appendTranscript(messages, { ...initial, text: "先看 main.ts 的入口。", endMs: 500 }, "call-one", 1000);
    messages = appendTranscript(messages, { ...initial, text: "先看 main.ts 的入口。", endMs: 500 }, "call-one", 1000);
    expect(messages).toHaveLength(2);
    expect(messages.map((message) => message.text)).toEqual(["先看 main.ts 的入口。", "哪个文件？"]);
    expect(messages[0]).toMatchObject({ id: "call-one:answer-1", role: "assistant", timestamp: 1100, origin: "voice", liveRunId: "call-one", startMs: 100, endMs: 500 });
    expect(firstSnapshot[0].text).toBe("先读");
  });
  it("keeps adjacent canonical items and reused IDs from another call as separate messages", () => {
    const item = { role: "assistant" as const, itemId: "answer-1", delta: "", text: "第一句", startMs: 0, endMs: 100 };
    let messages = appendTranscript([], item, "call-one", 1000);
    messages = appendTranscript(messages, { ...item, itemId: "answer-2", text: "第二句", startMs: 110, endMs: 200 }, "call-one", 1000);
    messages = appendTranscript(messages, { ...item, text: "新通话" }, "call-two", 2000);
    expect(messages.map((message) => ({ id: message.id, text: message.text }))).toEqual([
      { id: "call-one:answer-1", text: "第一句" },
      { id: "call-one:answer-2", text: "第二句" },
      { id: "call-two:answer-1", text: "新通话" },
    ]);
  });
  it("validates persisted controls and keeps a fully transparent composer", () => {
    saveVoiceAppearance({ ...defaultVoiceAppearance, composerOpacity: 0, showTranscript: false, textSize: 20 });
    expect(loadVoiceAppearance()).toMatchObject({ composerOpacity: 0, showTranscript: false, textSize: 20 });
    localStorage.setItem("moshi-hub.voice.appearance.v5", '{"textSize":999,"textColor":"url(https://evil)","transcriptWidth":0}');
    expect(loadVoiceAppearance()).toMatchObject({ textSize: 24, textColor: defaultVoiceAppearance.textColor, transcriptWidth: 14, transcriptTop: 0, transcriptHeight: 100 });
    saveVoiceAppearance({ ...defaultVoiceAppearance, transcriptTop: 25, transcriptHeight: 40, transcriptWidth: 17 });
    expect(loadVoiceAppearance()).toMatchObject({ transcriptTop: 25, transcriptHeight: 40, transcriptWidth: 17 });
    localStorage.setItem("moshi-hub.voice.appearance.v5", '{"transcriptTop":95,"transcriptHeight":99}');
    expect(loadVoiceAppearance()).toMatchObject({ transcriptTop: 85, transcriptHeight: 15 });
  });
});
