import { describe, expect, it, vi } from "vitest";
import type { ExecutionRecord } from "../../shared/execution-contracts";
import { CoreDatabase } from "../core/database";
import type { BotItem } from "../../shared/bot-items";
import { BotJournalStore, journalClosedItem, journalFromExecution, journalLine, reviewLinks, watchExecutionsForJournal, watchItemsForJournal } from "./bot-journal";

function execution(patch: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return {
    id: "exec-1", mode: "supervised", botId: "b1", conversationId: "c1", hostId: "h1", target: "s1", goal: "修好登录页\n细节略",
    state: "done", acceptance: [], rounds: 3, maxRounds: 50, deadlineAt: "2026-11-21T00:00:00.000Z",
    createdAt: "2026-11-20T08:00:00.000Z", updatedAt: "2026-11-20T09:00:00.000Z", finishedAt: "2026-11-20T09:00:00.000Z",
    lastReply: "已开 PR：https://github.com/acme/web/pull/42 。另见 https://gitlab.example.com/group/sub/app/-/merge_requests/7/diffs",
    ...patch,
  };
}

describe("bot journal", () => {
  it("finds pull and merge requests in text, once each", () => {
    expect(reviewLinks("见 https://github.com/acme/web/pull/42/files 和 https://github.com/acme/web/pull/42。还有 https://gitlab.com/g/p/-/merge_requests/3")).toEqual([
      { kind: "pr", url: "https://github.com/acme/web/pull/42", ref: "acme/web#42" },
      { kind: "mr", url: "https://gitlab.com/g/p/-/merge_requests/3", ref: "g/p!3" },
    ]);
    expect(reviewLinks("没有链接 https://github.com/acme/web/issues/9")).toEqual([]);
  });

  it("journals a completed execution once, with its links, and never a chat reply or an unfinished one", () => {
    const journal = new BotJournalStore(new CoreDatabase(":memory:"));
    const input = journalFromExecution(execution())!;
    expect(input).toMatchObject({ title: "修好登录页", outcome: "完成", source: { kind: "execution", id: "exec-1" } });
    const entry = journal.record(input)!;
    expect(entry.links.map((link) => link.ref)).toEqual(["acme/web#42", "group/sub/app!7"]);
    expect(journal.record(input)).toBeUndefined();
    expect(journalFromExecution(execution({ mode: "chat" }))).toBeUndefined();
    expect(journalFromExecution(execution({ state: "failed" }))).toBeUndefined();
    expect(journalLine(entry)).toBe("11-20 · 修好登录页 · 完成 · acme/web#42 · group/sub/app!7");
  });

  it("sums up work items and lists newest first, page by page", () => {
    const journal = new BotJournalStore(new CoreDatabase(":memory:"));
    const items = [
      { id: "w1", title: "a", instruction: "", acceptance: [], state: "done" as const, outcome: "succeeded" as const },
      { id: "w2", title: "b", instruction: "", acceptance: [], state: "done" as const, outcome: "not_reproduced" as const },
      { id: "w3", title: "c", instruction: "", acceptance: [], state: "done" as const, outcome: "succeeded" as const, result: "https://github.com/o/r/pull/1" },
    ];
    expect(journalFromExecution(execution({ workItems: items }))!.outcome).toBe("3 项：2 完成、1 未复现");
    for (let day = 1; day <= 5; day += 1) {
      journal.record({ botId: "b1", source: { kind: "execution", id: `e${day}` }, title: `第 ${day} 天`, finishedAt: `2026-11-0${day}T00:00:00.000Z` });
    }
    const first = journal.list("b1", { limit: 2 });
    expect(first.map((entry) => entry.title)).toEqual(["第 5 天", "第 4 天"]);
    expect(journal.list("b1", { limit: 2, before: first[1].id }).map((entry) => entry.title)).toEqual(["第 3 天", "第 2 天"]);
    expect(journal.recentLines("b1", 1)).toEqual(["11-05 · 第 5 天"]);
    expect(journal.list("b2")).toEqual([]);
  });

  it("journals executions as they complete and catches up on the last day at start", () => {
    const journal = new BotJournalStore(new CoreDatabase(":memory:"));
    let listener: ((value: ExecutionRecord) => void) | undefined;
    const executions = {
      list: () => [execution({ id: "recent" }), execution({ id: "old", finishedAt: "2026-11-01T00:00:00.000Z" })],
      onChange: (next: (value: ExecutionRecord) => void) => { listener = next; return () => { listener = undefined; }; },
    };
    const onRecorded = vi.fn();
    const stop = watchExecutionsForJournal(executions, journal, { now: () => Date.parse("2026-11-20T12:00:00.000Z"), onRecorded });
    expect(journal.list("b1").map((entry) => entry.source.id)).toEqual(["recent"]);
    listener!(execution({ id: "live", state: "running" }));
    listener!(execution({ id: "live", finishedAt: "2026-11-20T10:00:00.000Z" }));
    listener!(execution({ id: "live", finishedAt: "2026-11-20T10:00:00.000Z" }));
    expect(journal.list("b1").map((entry) => entry.source.id)).toEqual(["live", "recent"]);
    expect(onRecorded).toHaveBeenCalledTimes(2);
    stop();
    expect(listener).toBeUndefined();
  });

  it("journals a Bot work item that closed, for the work items to call", () => {
    const journal = new BotJournalStore(new CoreDatabase(":memory:"));
    const entry = journalClosedItem(journal, { botId: "b1", id: "item-7", title: "审核 #12", status: "done", text: "https://github.com/o/r/pull/12", closedAt: "2026-11-21T00:00:00.000Z" });
    expect(entry).toMatchObject({ source: { kind: "item", id: "item-7" }, outcome: "done", links: [{ ref: "o/r#12" }] });
  });

  it("journals a Bot item once when it closes, with its pull and merge requests and close note, and nothing still open", () => {
    const journal = new BotJournalStore(new CoreDatabase(":memory:"));
    const items = new Map<string, BotItem>();
    let notify: (change: { uids: string[] }) => void = () => undefined;
    watchItemsForJournal({ onChange: (listener) => { notify = listener; return () => undefined; }, get: (uid) => items.get(uid) }, journal);
    const item = (patch: Partial<BotItem>): BotItem => ({
      uid: "i1", number: 1, owner: { botId: "b1", name: "发布" }, title: "发 0.9.1", description: null, doneMeans: null, status: "working",
      chat: { id: "c1", kind: "chat", title: null }, madeBy: null, question: null, closeNote: null, wait: null,
      links: [{ kind: "pr", ref: "o/r#3", url: "https://github.com/o/r/pull/3", repo: "o/r", number: 3 }, { kind: "url", ref: "https://example.com" }],
      version: 1, lastEventId: "1", othersLastEventId: "1", snoozedUntil: null, lastActivityAt: 0, createdAt: 0, updatedAt: 0, closedAt: null,
      ...patch,
    } as BotItem);
    items.set("i1", item({}));
    notify({ uids: ["i1"] });
    expect(journal.list("b1")).toEqual([]);
    items.set("i1", item({ status: "done", closeNote: "已发布", closedAt: Date.parse("2026-11-23T10:00:00Z") }));
    notify({ uids: ["i1"] });
    notify({ uids: ["i1"] });
    expect(journal.list("b1")).toEqual([expect.objectContaining({ source: { kind: "item", id: "i1" }, outcome: "done", conversationId: "c1", links: [{ kind: "pr", url: "https://github.com/o/r/pull/3", ref: "o/r#3" }] })]);
  });
});
