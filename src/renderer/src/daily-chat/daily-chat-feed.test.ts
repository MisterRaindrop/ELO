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
