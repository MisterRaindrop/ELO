import { describe, expect, it } from "vitest";
import { readSessionSearchAnswer, SessionSearchOutputError } from "./session-search-protocol";

const hit = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  agent: "codex", id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "t", cwd: "/srv", created: 1_700_000_000, updated: 1_700_000_100,
  messages: 3, path: "/home/u/.codex/sessions/x.jsonl", role: "assistant", at: 1_700_000_050, snippet: [["a", 0], ["b", 1]], score: 2.5, ...extra,
});
const line = (value: unknown): string => `${JSON.stringify(value)}\n`;

describe("reading the script's answer", () => {
  it("takes the last line, turns epoch seconds into ISO times and snippet pairs into parts", () => {
    const answer = readSessionSearchAnswer(`noise from a login script\n${line({ v: 1, op: "search", hits: [hit()], truncated: false, index: { built: true, mode: "trigram", sessions: 2, messages: 9, due: 1, partial: true, lastPass: 1_700_000_200, bytes: 10, sqlite: "3.45.1" }, pass: { locked: false, left: 1, failed: 0 }, ms: 12 })}`, "host:h");
    expect(answer).toEqual({
      index: { built: true, mode: "trigram", sessions: 2, messages: 9, due: 1, partial: true, lastPassAt: 1_700_000_200_000, bytes: 10, sqlite: "3.45.1" },
      pass: { locked: false, left: 1, failed: 0 },
      hits: [{
        source: "host:h", agent: "codex", sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "t", cwd: "/srv",
        createdAt: "2023-11-14T22:13:20.000Z", updatedAt: "2023-11-14T22:15:00.000Z", messageCount: 3, path: "/home/u/.codex/sessions/x.jsonl",
        role: "assistant", at: "2023-11-14T22:14:10.000Z", snippet: [{ text: "a" }, { text: "b", mark: true }], score: 2.5,
      }],
      truncated: false,
      ms: 12,
    });
  });

  it("leaves out a result whose id could not go into a resume command as it is", () => {
    // One starting with "-" would read as an option after --resume.
    for (const id of ["abc", "aaaaaaaa; rm -rf ~", "$(reboot)xxxxxxxx", "a".repeat(161), 12, "--version-aaaa", "-aaaaaaaa"]) {
      expect(readSessionSearchAnswer(line({ v: 1, hits: [hit({ id })] }), "local").hits).toEqual([]);
    }
  });

  it("cuts what a host sends to the limits, and rejects what is not an answer", () => {
    const long = readSessionSearchAnswer(line({ v: 1, hits: [hit({ title: "x".repeat(5_000), snippet: Array.from({ length: 200 }, () => ["y".repeat(100), 1]) })] }), "local");
    expect(long.hits![0]!.title).toHaveLength(400);
    expect(long.hits![0]!.snippet!.map((part) => part.text).join("")).toHaveLength(2_000);
    const many = readSessionSearchAnswer(line({ v: 1, hits: Array.from({ length: 80 }, () => hit()) }), "local");
    expect(many.hits).toHaveLength(50);
    expect(many.truncated).toBe(true);
    for (const bad of ["", "not json", line({ v: 2 }), line([1]), line({ v: 1, hits: {} }), line({ v: 1, hits: [hit({ agent: "gemini" })] }), line({ v: 1, hits: [hit({ snippet: [[1, 0]] })] }), line({ v: 1, error: "made-up" })]) {
      expect(() => readSessionSearchAnswer(bad, "local"), bad).toThrow(SessionSearchOutputError);
    }
  });

  it("passes the script's own errors on", () => {
    expect(readSessionSearchAnswer(line({ v: 1, error: "no-sqlite" }), "local")).toEqual({ error: "no-sqlite" });
    expect(readSessionSearchAnswer(line({ v: 1, error: "busy" }), "local")).toEqual({ error: "busy" });
    expect(readSessionSearchAnswer(line({ v: 1, error: "unsafe" }), "local")).toEqual({ error: "unsafe" });
    expect(readSessionSearchAnswer(line({ v: 1, op: "clear", existed: false, removed: true }), "local")).toEqual({ existed: false });
  });
});
