import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileGlobalSearch } from "./mobile-global-search";

const activity = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
const session = (id: string, fields: Partial<{ name: string; hostID: string; directory: string; agentType: string; lastActivityAt: string }> = {}) =>
  ({ id, hostID: "mac", name: id, ...fields });

afterEach(() => { vi.useRealTimers(); });

describe("mobile global search", () => {
  it("validates queries and clamps finite result limits", async () => {
    const snapshot = vi.fn(() => ({ sessions: Array.from({ length: 60 }, (_, index) => session(`match ${index}`)) }));
    const search = new MobileGlobalSearch({ snapshot });
    for (const input of [undefined, null, [], 1, {}, { query: " " }, { query: "a\0b" }, { query: 123 }, { query: "a".repeat(201) }]) {
      await expect(search.search(input)).rejects.toThrow(/invalid global search/iu);
    }
    for (const limit of [null, "1", Infinity, NaN]) {
      await expect(search.search({ query: "match", limit })).rejects.toThrow("Invalid global search limit");
    }
    expect(snapshot).not.toHaveBeenCalled();
    expect(await search.search({ query: "x".repeat(200) })).toEqual({ query: "x".repeat(200), hits: [] });
    expect((await search.search({ query: "match" })).hits).toHaveLength(25);
    expect((await search.search({ query: "match", limit: 900 })).hits).toHaveLength(50);
    expect((await search.search({ query: "match", limit: -10 })).hits).toHaveLength(1);
    expect((await search.search({ query: "match", limit: 2.9 })).hits).toHaveLength(2);
  });

  it("ranks matches before recency and searches session names, directories, agents, and host names", async () => {
    const search = new MobileGlobalSearch({ snapshot: () => ({
      hosts: [{ id: "remote", name: "Storage server" }],
      sessions: [session("host-only", { hostID: "remote", lastActivityAt: activity(20) }),
        session("invalid-date", { name: "other storage", lastActivityAt: "invalid" }),
        session("new", { name: "Storage", lastActivityAt: activity(4) }),
        session("older", { name: "Storage", lastActivityAt: activity(2) }),
        session("agent-only", { agentType: "storage-agent", lastActivityAt: activity(22) }),
        session("path-only", { directory: "/Storage/archive" })],
    }) });
    const result = await search.search({ query: "  sToRaGe \n" });
    expect(result.query).toBe("sToRaGe");
    expect(result.hits.filter(({ kind }) => kind === "session").map(({ sessionId }) => sessionId))
      .toEqual(["new", "older", "invalid-date", "agent-only", "path-only", "host-only"]);
    expect(result.hits.at(-1)).toMatchObject({ hostId: "remote", subtitle: "Storage server", score: expect.any(Number) });
  });

  it("deduplicates projects by host and directory and keeps the most recent activity", async () => {
    const directory = "/work/literal [test]";
    const search = new MobileGlobalSearch({ snapshot: () => ({ sessions: [
      session("old", { directory, lastActivityAt: activity(1) }),
      session("new", { directory, lastActivityAt: activity(3) }),
      session("remote", { directory, hostID: "ssh", lastActivityAt: activity(2) }),
    ] }) });
    const results = (await search.search({ query: "[TEST]" })).hits.filter(({ kind }) => kind === "project");
    expect(results).toMatchObject([
      { title: "literal [test]", hostId: "mac", directory, updatedAt: activity(3) },
      { title: "literal [test]", hostId: "ssh", directory, updatedAt: activity(2) },
    ]);
    expect(new Set(results.map(({ id }) => id)).size).toBe(2);
  });

  it("returns user and assistant message links with snippets around the first literal match", async () => {
    const readSessionTranscript = vi.fn().mockResolvedValue({ entries: [
      { id: "a", kind: "assistant", text: `${"prefix ".repeat(40)}BRANCH\n[C++] ${"details ".repeat(30)}BRANCH [C++]` },
      { id: "u", kind: "user", text: "branch [C++] accepted" },
      { id: "t", kind: "tool", text: "branch [C++] should be ignored" },
      { id: "n", kind: "notice", text: "branch [C++] should be ignored" },
    ] });
    const search = new MobileGlobalSearch({ snapshot: () => ({ sessions: [session("code")] }), readSessionTranscript });
    const { hits } = await search.search({ query: "branch [c++]" });
    expect(hits).toMatchObject([
      { kind: "message", sessionId: "code", messageId: "u", snippet: "branch [C++] accepted" },
      { kind: "message", sessionId: "code", messageId: "a", snippet: expect.stringMatching(/^….*BRANCH \[C\+\+\].*…$/u) },
    ]);
    expect(hits[1].snippet?.length).toBeLessThanOrEqual(140);
    expect(hits[1].snippet?.match(/BRANCH/gu)).toHaveLength(1);
  });

  it("scans the newest 15 transcripts by default with at most five active readers", async () => {
    vi.useFakeTimers();
    let active = 0;
    let maxActive = 0;
    const readSessionTranscript = vi.fn(async () => {
      maxActive = Math.max(maxActive, ++active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return { entries: [{ id: "match", kind: "user", text: "needle" }] };
    });
    const sessions = Array.from({ length: 19 }, (_, index) => session(`session-${index}`, { lastActivityAt: activity(index + 1) }));
    const search = new MobileGlobalSearch({ snapshot: () => ({ sessions }), readSessionTranscript });
    const pending = search.search({ query: "needle" });
    await vi.runAllTimersAsync();
    const ids = sessions.slice(4).reverse().map(({ id }) => id);
    expect(readSessionTranscript.mock.calls.flat()).toEqual(ids);
    expect((await pending).hits.map(({ sessionId }) => sessionId)).toEqual(ids);
    expect(maxActive).toBe(5);
  });

  it("returns available hits when a read hangs or rejects and respects a custom scan budget", async () => {
    vi.useFakeTimers();
    let rejectLate!: (error: Error) => void;
    const readSessionTranscript = vi.fn(async (id: string) => {
      if (id === "hang") return new Promise<never>((_resolve, reject) => { rejectLate = reject; });
      if (id === "fail") throw new Error("Unavailable");
      return { entries: [{ id: "m", kind: "assistant", text: "found" }] };
    });
    const snapshot = () => ({ sessions: [session("hang", { name: "found" }), session("fail"), session("fast"), session("skipped")] });
    const search = new MobileGlobalSearch({ snapshot, readSessionTranscript, maxTranscriptSessions: 3 });
    const pending = search.search({ query: "found" });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await pending).hits.map(({ sessionId }) => sessionId)).toEqual(["hang", "fast"]);
    expect(readSessionTranscript.mock.calls.flat()).toEqual(["hang", "fail", "fast"]);
    rejectLate(new Error("Late rejection"));
    await vi.runAllTimersAsync();

    readSessionTranscript.mockClear();
    const disabled = new MobileGlobalSearch({ snapshot, readSessionTranscript, maxTranscriptSessions: 0 });
    expect((await disabled.search({ query: "found" })).hits.map(({ kind }) => kind)).toEqual(["session"]);
    expect(readSessionTranscript).not.toHaveBeenCalled();
  });

  it("leaves hung readers in their slots while returning within the timeout", async () => {
    vi.useFakeTimers();
    const readSessionTranscript = vi.fn(() => new Promise<never>(() => {}));
    const sessions = Array.from({ length: 10 }, (_, index) => session(`thread${index}`));
    const search = new MobileGlobalSearch({ snapshot: () => ({ sessions }), readSessionTranscript });
    const pending = search.search({ query: "thread" });
    const concurrent = search.search({ query: "thread0" });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await pending).hits).toHaveLength(10);
    expect((await concurrent).hits).toHaveLength(1);
    const next = search.search({ query: "thread1" });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await next).hits).toHaveLength(1);
    expect(readSessionTranscript).toHaveBeenCalledTimes(5);
  });
});
