import { describe, expect, it, vi } from "vitest";
import type { DailyChatCreateAndSendResponse, DailyChatSnapshotPatch, DailyChatSnapshotResponse, DailyChatTargetBinding } from "../../../shared/daily-chat";
import type { ChatEvent, ChatSnapshot } from "../chat/chat-feed";
import { createDailyChatFeed, type DailyChatFeedClient } from "./daily-chat-feed";

const base = { agent: "codex", model: "gpt", status: "idle" } as const;
const row = (id: string, text = id): ChatEvent => ({ id, kind: "assistant", text });
const delivery: DailyChatCreateAndSendResponse = {
  turnId: "turn", summaryVersion: 2,
  chat: {
    id: "chat", title: "Chat", driver: "codex", binding: { kind: "cli", provider: "codex", accountId: "system" },
    status: "working", pinned: false, unread: false, hasPendingPrompt: false, lastReplySeq: 0, readReplySeq: 0,
    createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
  },
};

function page(snapshotVersion: number, events: ChatEvent[], earlierCursor?: string): DailyChatSnapshotResponse {
  return { chatId: "chat", snapshotVersion, snapshot: { ...base, events, hasEarlier: Boolean(earlierCursor) }, earlierCursor };
}

function setup(initial = page(1, [row("first")]), getBinding?: () => DailyChatTargetBinding | undefined) {
  let subscriber: ((patch: DailyChatSnapshotPatch) => void) | undefined;
  const removeListener = vi.fn(() => { subscriber = undefined; });
  const unused = async (): Promise<never> => { throw new Error("Unexpected action"); };
  const client = {
    snapshot: vi.fn<DailyChatFeedClient["snapshot"]>().mockResolvedValue(initial),
    send: vi.fn<DailyChatFeedClient["send"]>(unused),
    stop: vi.fn<DailyChatFeedClient["stop"]>().mockResolvedValue(undefined),
    answer: vi.fn<DailyChatFeedClient["answer"]>().mockResolvedValue(undefined),
    recover: vi.fn<DailyChatFeedClient["recover"]>().mockResolvedValue(delivery),
    onDailyChatSnapshotPatch(listener: (patch: DailyChatSnapshotPatch) => void) { subscriber = listener; return removeListener; },
  } satisfies DailyChatFeedClient;
  const feed = createDailyChatFeed("chat", client, getBinding);
  const snapshots: ChatSnapshot[] = [];
  const unsubscribe = feed.subscribe((snapshot) => snapshots.push(snapshot));
  return {
    feed, client, removeListener, unsubscribe,
    current: () => snapshots.at(-1)!,
    push: (patch: DailyChatSnapshotPatch) => subscriber?.(patch),
  };
}

describe("daily chat feed", () => {
  it("applies active turn metadata and clears it when the next head omits it", async () => {
    const { push, current } = setup();
    await vi.waitFor(() => expect(current().status).toBe("idle"));
    const activeTurn = { id: "turn", startedAt: 10, waitedMs: 5 };
    push({ chatId: "chat", snapshotVersion: 2, head: { ...base, status: "working", activeTurn } });
    expect(current().activeTurn).toEqual(activeTurn);
    push({ chatId: "chat", snapshotVersion: 3, head: base });
    expect(current().activeTurn).toBeUndefined();
  });

  it("begins with a snapshot and merges incremental events by id in transcript order", async () => {
    const { feed, current, push, client } = setup(page(1, [row("a"), row("b")], "older"));
    expect(current().status).toBe("starting");
    expect(feed.draftKey).toBe("daily-chat:chat");
    await vi.waitFor(() => expect(current().events).toEqual([row("a"), row("b")]));
    push({ chatId: "other-chat", snapshotVersion: 2, head: base, upsert: [row("other")] });
    push({ chatId: "chat", snapshotVersion: 2, head: { ...base, status: "working" }, remove: ["a"], upsert: [row("b", "updated"), row("c")] });
    push({ chatId: "chat", snapshotVersion: 2, head: base, upsert: [row("duplicate")] });
    expect(current()).toMatchObject({ status: "working", events: [row("b", "updated"), row("c")], hasEarlier: true });
    expect(client.snapshot).toHaveBeenCalledOnce();
    push({ ...page(3, [row("replacement")]) });
    expect(current()).toMatchObject({ events: [row("replacement")], hasEarlier: false });
  });

  it("re-establishes the baseline on skipped versions and reset, applying patches received during the fetch", async () => {
    const { current, push, client } = setup();
    await vi.waitFor(() => expect(current().status).toBe("idle"));
    let finishSnapshot!: (result: DailyChatSnapshotResponse) => void;
    client.snapshot.mockReturnValueOnce(new Promise((resolve) => { finishSnapshot = resolve; }));
    push({ chatId: "chat", snapshotVersion: 4, head: base, upsert: [row("four")] });
    push({ chatId: "chat", snapshotVersion: 5, head: { ...base, status: "working" }, upsert: [row("five")] });
    expect(client.snapshot).toHaveBeenNthCalledWith(2, { chatId: "chat" });
    finishSnapshot(page(4, [row("fresh"), row("four")]));
    await vi.waitFor(() => expect(current().events).toEqual([row("fresh"), row("four"), row("five")]));
    expect(current().status).toBe("working");

    client.snapshot.mockResolvedValueOnce(page(6, [row("reset")]));
    push({ chatId: "chat", snapshotVersion: 6, reset: true });
    await vi.waitFor(() => expect(current().events).toEqual([row("reset")]));
    expect(client.snapshot).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["version count", 1000, 8],
    ["payload size", 6, 400_000],
  ] as const)("drops buffered replies beyond the %s budget, then replays only contiguous new deltas", async (_, count, size) => {
    const { current, push, client, feed } = setup(page(1, [row("first")], "older"));
    await vi.waitFor(() => expect(current().status).toBe("idle"));
    let finish!: (result: DailyChatSnapshotResponse) => void;
    client.snapshot.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const last = count + 2;
    for (let version = 3; version <= last; version++) {
      push({ chatId: "chat", snapshotVersion: version, head: base, upsert: [row("tail", "x".repeat(size))] });
    }
    await feed.loadEarlier();
    expect(client.snapshot).toHaveBeenCalledTimes(2);
    expect(current().events).toEqual([row("first")]);
    // A baseline at 2 could drain an unbounded queue and would incorrectly avoid the recovery read.
    finish(page(2, [row("old")]));
    await vi.waitFor(() => expect(client.snapshot).toHaveBeenCalledTimes(3));
    push({ chatId: "chat", snapshotVersion: last + 2, head: base, upsert: [row("second")] });
    push({ chatId: "chat", snapshotVersion: last + 1, head: base, upsert: [row("first")] });
    finish(page(last, [row("fresh")]));
    await vi.waitFor(() => expect(current().events).toEqual([row("fresh"), row("first"), row("second")]));
    expect(client.snapshot).toHaveBeenCalledTimes(3);
    feed.dispose();
  });

  it("backs off after failed or stale recovery, cancels retries on catch-up and disconnect", async () => {
    vi.useFakeTimers();
    try {
      const { current, push, client, unsubscribe } = setup();
      await vi.advanceTimersByTimeAsync(0);
      client.snapshot.mockRejectedValueOnce(new Error("offline"));
      push({ chatId: "chat", snapshotVersion: 3, head: base, upsert: [row("three")] });
      await vi.advanceTimersByTimeAsync(0);
      expect(current()).toMatchObject({ status: "unavailable", events: [row("first")] });
      push({ chatId: "chat", snapshotVersion: 4, head: base, upsert: [row("four")] });
      await vi.advanceTimersByTimeAsync(249);
      expect(client.snapshot).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(client.snapshot).toHaveBeenCalledTimes(3);
      push({ chatId: "chat", snapshotVersion: 2, head: base, upsert: [row("two")] });
      expect(current()).toMatchObject({ status: "idle", events: [row("first"), row("two"), row("three"), row("four")] });
      await vi.advanceTimersByTimeAsync(1000);
      expect(client.snapshot).toHaveBeenCalledTimes(3);
      push({ chatId: "chat", snapshotVersion: 5, reset: true });
      await vi.advanceTimersByTimeAsync(0);
      unsubscribe();
      await vi.advanceTimersByTimeAsync(10000);
      expect(client.snapshot).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("merges earlier pages at the current version, deduplicates requests, and retains the live header and rows", async () => {
    const { feed, client, current, push } = setup(page(1, [row("live", "live copy")], "one"));
    await vi.waitFor(() => expect(current().hasEarlier).toBe(true));
    let finishPage!: (result: DailyChatSnapshotResponse) => void;
    client.snapshot.mockReturnValueOnce(new Promise((resolve) => { finishPage = resolve; }));
    const request = feed.loadEarlier();
    expect(feed.loadEarlier()).toBe(request);
    expect(client.snapshot).toHaveBeenLastCalledWith({ chatId: "chat", beforeCursor: "one" });
    finishPage(page(1, [row("older"), row("live", "historical copy")], "two"));
    await request;
    expect(current().events).toEqual([row("older"), row("live", "live copy")]);
    push({ chatId: "chat", snapshotVersion: 2, head: { ...base, status: "working" }, upsert: [row("new")] });
    client.snapshot.mockResolvedValueOnce(page(2, [row("oldest")]));
    await feed.loadEarlier();
    expect(client.snapshot).toHaveBeenLastCalledWith({ chatId: "chat", beforeCursor: "two" });
    expect(current()).toMatchObject({ events: [row("oldest"), row("older"), row("live", "live copy"), row("new")], status: "working", hasEarlier: false });
  });

  it("discards a page that races a live patch or comes back at a different version", async () => {
    const { feed, current, push, client } = setup(page(1, [row("live")], "one"));
    await vi.waitFor(() => expect(current().hasEarlier).toBe(true));
    let finishPage!: (result: DailyChatSnapshotResponse) => void;
    client.snapshot.mockReturnValueOnce(new Promise((resolve) => { finishPage = resolve; }));
    const request = feed.loadEarlier();
    push({ chatId: "chat", snapshotVersion: 2, head: { ...base, status: "working" }, upsert: [row("new")] });
    finishPage(page(1, [row("stale")]));
    await request;
    expect(current()).toMatchObject({ status: "working", events: [row("live"), row("new")], hasEarlier: true });
    client.snapshot.mockResolvedValueOnce(page(3, [row("newer but not live")]));
    await feed.loadEarlier();
    expect(current().events).toEqual([row("live"), row("new")]);
    expect(client.snapshot).toHaveBeenLastCalledWith({ chatId: "chat", beforeCursor: "one" });
  });

  it("forwards text, images, answers, stop and retry or dismiss for the current recovery turn", async () => {
    const { feed, client, current, push } = setup({ ...page(1, []), recoveryTurnId: "interrupted" });
    await vi.waitFor(() => expect(current().status).toBe("idle"));
    const images = [{ name: "test.png", mimeType: "image/png", data: "AA==" }];
    client.send.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(delivery);
    await expect(feed.send("hello", images)).rejects.toThrow("offline");
    await feed.send("hello", images);
    const sent = client.send.mock.calls[0][0];
    expect(sent).toMatchObject({ chatId: "chat", text: "hello", images, clientMessageId: expect.any(String) });
    expect(sent).not.toHaveProperty("binding");
    expect(client.send.mock.calls[1][0]).toEqual(sent);
    await feed.stop();
    await feed.answer("p", ["yes"], "okay");
    await feed.recover?.();
    await feed.recover?.("cancel");
    expect(client.stop).toHaveBeenCalledWith({ chatId: "chat" });
    expect(client.answer).toHaveBeenCalledWith({ chatId: "chat", promptId: "p", answer: { optionIds: ["yes"], text: "okay" } });
    expect(client.recover.mock.calls).toEqual([
      [{ chatId: "chat", turnId: "interrupted", action: "retry" }],
      [{ chatId: "chat", turnId: "interrupted", action: "dismiss" }],
    ]);
    push({ chatId: "chat", snapshotVersion: 2, head: base });
    await feed.recover?.();
    expect(client.recover).toHaveBeenCalledTimes(2);
  });

  it("forwards attachment-only messages and retries only the same attachment delivery", async () => {
    const { feed, client } = setup();
    const folder = { id: "dir", kind: "folder", category: "folder", hostPath: "/tmp/demo", name: "demo", sizeBytes: 10 } as const;
    client.send.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(delivery);
    await expect(feed.send("", [], { attachments: [folder] })).rejects.toThrow("offline");
    await expect(feed.send("", undefined, { attachments: [{ ...folder }] })).rejects.toThrow("offline");
    await feed.send("", [], { attachments: [{ ...folder, hostPath: "/tmp/other/demo" }] });
    const [[first], [second], [changed]] = client.send.mock.calls;
    expect(first).toEqual({ chatId: "chat", text: "", attachments: [folder], clientMessageId: expect.any(String) });
    expect(second).toEqual(first);
    expect(changed.clientMessageId).not.toBe(first.clientMessageId);
  });

  it("reads the current binding on each send and omits it when the getter returns undefined", async () => {
    let binding: DailyChatTargetBinding | undefined;
    const { feed, client } = setup(undefined, () => binding);
    client.send.mockResolvedValue(delivery);
    await feed.send("Use the conversation binding");
    expect(client.send.mock.calls[0][0]).not.toHaveProperty("binding");

    binding = { kind: "cli", provider: "codex", accountId: "system", model: "gpt", effort: "high" };
    const images = [{ name: "test.png", mimeType: "image/png", data: "AA==" }];
    await feed.send("Use the new selection", images);
    expect(client.send).toHaveBeenLastCalledWith({
      chatId: "chat", clientMessageId: expect.any(String), text: "Use the new selection", images, binding,
    });
  });

  it("unsubscribes when hidden, refreshes on resubscribe, and removes the listener when disposed", async () => {
    const { unsubscribe, removeListener, current, feed, client } = setup();
    await vi.waitFor(() => expect(current().status).toBe("idle"));
    unsubscribe();
    expect(removeListener).toHaveBeenCalledOnce();
    const listener = vi.fn();
    client.snapshot.mockResolvedValueOnce(page(5, [row("after reopen")]));
    feed.subscribe(listener);
    await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ events: [row("after reopen")] })));
    feed.dispose();
    expect(removeListener).toHaveBeenCalledTimes(2);
  });
});
