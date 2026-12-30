import { describe, expect, it } from "vitest";
import { ChatTimeline, MAX_ROWS, MAX_ROWS_WITH_HISTORY, MAX_TOOL_CHARS, PromptQueue } from "./chat-timeline";
import { JsonLineFramer, type FramedLine } from "./json-lines";

describe("JSON lines from an Agent", () => {
  const collect = (maxLineBytes?: number) => {
    const lines: FramedLine[] = [];
    return { lines, framer: new JsonLineFramer((line) => lines.push(line), maxLineBytes) };
  };

  it("reads a frame split anywhere, even inside a UTF-8 character, and several in one chunk", () => {
    const { lines, framer } = collect();
    const bytes = Buffer.from('{"text":"中文"}\r\n{"n":1}\n{"n":2}\n');
    for (const byte of bytes.subarray(0, 12)) framer.push(Buffer.from([byte]));
    framer.push(bytes.subarray(12));
    expect(lines).toEqual([
      { kind: "frame", value: { text: "中文" }, line: '{"text":"中文"}' },
      { kind: "frame", value: { n: 1 }, line: '{"n":1}' },
      { kind: "frame", value: { n: 2 }, line: '{"n":2}' },
    ]);
  });

  it("reports what is not a JSON object, and keeps reading", () => {
    const { lines, framer } = collect();
    framer.push('oops\n[1,2]\n\n{"ok":true}\n');
    expect(lines.map((line) => line.kind)).toEqual(["malformed", "malformed", "frame"]);
    expect(lines[0]).toEqual({ kind: "malformed", text: "oops" });
  });

  it("skips a line past the limit without keeping it, then reads on", () => {
    const { lines, framer } = collect(64);
    framer.push(`{"big":"${"x".repeat(50)}`);
    framer.push(`${"y".repeat(100)}"}\n{"after":1}\n`);
    expect(lines).toEqual([{ kind: "oversized", bytes: 160 }, { kind: "frame", value: { after: 1 }, line: '{"after":1}' }]);
  });

  it("counts a last line without a newline when the stream ends", () => {
    const { lines, framer } = collect();
    framer.push('{"last":true}');
    expect(lines).toEqual([]);
    framer.end();
    expect(lines).toEqual([{ kind: "frame", value: { last: true }, line: '{"last":true}' }]);
  });
});

describe("a chat's rows", () => {
  it("sends new rows, changed rows and nothing twice", () => {
    const timeline = new ChatTimeline();
    timeline.upsert({ id: "a", kind: "user", text: "hi" });
    timeline.appendText("b", "Hel", { kind: "assistant" });
    expect(timeline.takePatch()).toEqual({ reset: false, upsert: [{ id: "a", kind: "user", text: "hi" }, { id: "b", kind: "assistant", text: "Hel" }], prepend: [], remove: [] });
    timeline.appendText("b", "lo", { kind: "assistant" });
    expect(timeline.takePatch()?.upsert).toEqual([{ id: "b", kind: "assistant", text: "Hello" }]);
    expect(timeline.takePatch()).toBeUndefined();
    expect(timeline.events.map((row) => row.id)).toEqual(["a", "b"]);
  });

  it("clips a tool's output", () => {
    const timeline = new ChatTimeline();
    timeline.upsert({ id: "r", kind: "result", text: "x".repeat(MAX_TOOL_CHARS + 10) });
    expect(timeline.get("r")!.text.length).toBe(MAX_TOOL_CHARS + 1);
  });

  it("drops the oldest rows past the limit, telling the window only about rows it has seen", () => {
    const timeline = new ChatTimeline();
    for (let at = 0; at < MAX_ROWS; at += 1) timeline.upsert({ id: `r${at}`, kind: "assistant", text: "x" });
    timeline.takePatch();
    timeline.upsert({ id: "new", kind: "assistant", text: "y" });
    const patch = timeline.takePatch()!;
    expect(timeline.size).toBeLessThan(MAX_ROWS);
    expect(patch.remove[0]).toBe("r0");
    expect(patch.remove).not.toContain("new");
    expect(patch.upsert.map((row) => row.id)).toEqual(["new"]);
    expect(timeline.events[0].id).toBe(patch.remove.length === 0 ? "r0" : `r${patch.remove.length}`);
  });

  it("prepends earlier history once, and keeps the cursor of the oldest row", () => {
    const timeline = new ChatTimeline();
    timeline.replaceAll([{ id: "h2", kind: "user", text: "two" }], [200], { identity: "id", start: 200 });
    expect(timeline.takePatch()?.reset).toBe(true);
    expect(timeline.hasEarlier).toBe(true);
    timeline.prepend([{ id: "h1", kind: "user", text: "one" }, { id: "h2", kind: "user", text: "two" }], [0, 200], undefined);
    expect(timeline.events.map((row) => row.id)).toEqual(["h1", "h2"]);
    expect(timeline.takePatch()).toEqual({ reset: false, upsert: [], prepend: [{ id: "h1", kind: "user", text: "one" }], remove: [] });
    expect(timeline.hasEarlier).toBe(false);
  });
});

describe("a chat's rows within their bounds", () => {
  it("includes thumbnail data in the timeline memory limit even for empty user text", () => {
    const timeline = new ChatTimeline();
    const file = { id: "i", name: "i.jpg", kind: "image", category: "image", sizeBytes: 1,
      thumbnailDataUrl: "data:image/jpeg;base64," + "x".repeat(90_000) } as const;
    for (let i = 0; i < 10; i++) timeline.upsert({ id: String(i), kind: "user", text: "", attachments: Array(30).fill(file) });
    expect(timeline.has("0")).toBe(false);
    expect(timeline.has("9")).toBe(true);
  });

  it("keeps only the newest rows of an earlier page that would go past the limit, and reads no further", () => {
    const timeline = new ChatTimeline();
    const live = Array.from({ length: MAX_ROWS_WITH_HISTORY - 2 }, (_, at) => ({ id: `h${at}`, kind: "user" as const, text: "x" }));
    timeline.replaceAll(live, live.map((_, at) => 1_000 + at), { identity: "id", start: 1_000 });
    timeline.takePatch();
    timeline.prepend([{ id: "p0", kind: "user", text: "0" }, { id: "p1", kind: "user", text: "1" }, { id: "p2", kind: "user", text: "2" }], [0, 10, 20], { identity: "id", start: 0 });
    expect(timeline.size).toBe(MAX_ROWS_WITH_HISTORY);
    expect(timeline.events.slice(0, 2).map((row) => row.id)).toEqual(["p1", "p2"]);
    expect(timeline.hasEarlier).toBe(false);
    expect(timeline.earlier).toBeUndefined();
  });
});

describe("open prompts", () => {
  it("shows the first, replaces a question with the next one of the same request, and forgets answered ones", () => {
    const queue = new PromptQueue();
    const prompt = (id: string) => ({ prompt: { id, kind: "permission" as const, title: id, options: [] }, answer: () => undefined });
    queue.add(prompt("a"));
    queue.add(prompt("b"));
    queue.replace("a", prompt("a2"));
    expect(queue.current?.prompt.id).toBe("a2");
    expect(queue.remove("a2")).toBe(true);
    expect(queue.current?.prompt.id).toBe("b");
    expect(queue.find("a")).toBeUndefined();
  });
});

it("retains first-seen timing and turn identity through deltas and confirmation", () => {
  const timeline = new ChatTimeline();
  timeline.appendText("t", "a", { kind: "tool", startedAt: 10, turnId: "turn", toolKind: "read", toolStatus: "running" });
  timeline.appendText("t", "b", { kind: "tool" });
  expect(timeline.get("t")).toMatchObject({ text: "ab", toolKind: "read", toolStatus: "running" });
  timeline.upsert({ id: "t", kind: "tool", text: "abc", startedAt: 20 });
  timeline.upsert({ id: "t", kind: "tool", text: "done" });
  expect(timeline.get("t")).toMatchObject({ startedAt: 10, turnId: "turn" });
});
