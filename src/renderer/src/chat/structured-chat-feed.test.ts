import { describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../shared/contracts";
import type { ChatSnapshot, StructuredChatPatch } from "../../../shared/structured-chat";
import { applyRows, createStructuredChat, fitStructuredChatImage, MAX_STRUCTURED_CHAT_IMAGE_BYTES, StructuredChatFeed, type StructuredChatBridge } from "./structured-chat-feed";

function bridge(snapshot: () => { version: number; snapshot: ChatSnapshot } | Promise<{ version: number; snapshot: ChatSnapshot }>) {
  let push: ((patch: StructuredChatPatch) => void) | undefined;
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === ipcChannels.structuredChatSnapshot) return { chatId: "c", ...(await snapshot()) };
    if (channel === ipcChannels.structuredChatSend && (payload as { text: string }).text === "fail") {
      throw new Error("Error invoking remote method 'structured-chat:send': Error: Codex 已停止");
    }
    return undefined;
  });
  const value: StructuredChatBridge = {
    invoke: invoke as StructuredChatBridge["invoke"],
    onStructuredChat: (listener) => { push = listener; return () => { push = undefined; }; },
  };
  return { value, invoke, push: (patch: StructuredChatPatch) => push?.(patch), listening: () => !!push };
}

const head = (status: ChatSnapshot["status"] = "idle") => ({ agent: "codex", status, hasEarlier: false });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("a structured chat's feed", () => {
  it("sends compact instructions over IPC and reflects transient compaction state", async () => {
    const ipc = bridge(() => ({ version: 1, snapshot: { ...head(), events: [] } }));
    const feed = new StructuredChatFeed("c", { bridge: ipc.value });
    feed.subscribe(vi.fn());
    await flush();
    await feed.compactContext("keep tests");
    expect(ipc.invoke).toHaveBeenCalledWith(ipcChannels.structuredChatCompact, { chatId: "c", instructions: "keep tests" });
    ipc.push({ chatId: "c", version: 2, head: { ...head(), compacting: true } });
    expect(feed.getSnapshot().compacting).toBe(true);
    ipc.push({ chatId: "c", version: 3, head: head() });
    expect(feed.getSnapshot().compacting).toBeFalsy();
    feed.dispose();
  });

  it("applies active turn metadata and clears it when the next head omits it", async () => {
    const ipc = bridge(() => ({ version: 1, snapshot: { ...head(), events: [] } }));
    const feed = new StructuredChatFeed("c", { bridge: ipc.value });
    feed.subscribe(vi.fn());
    await flush();
    const current = () => feed.getSnapshot();
    const push = ipc.push;
    const base = head();
    const activeTurn = { id: "turn", startedAt: 10, waitedMs: 5 };
    push({ chatId: "c", version: 2, head: { ...base, status: "working", activeTurn } });
    expect(current().activeTurn).toEqual(activeTurn);
    push({ chatId: "c", version: 3, head: base });
    expect(current().activeTurn).toBeUndefined();
    feed.dispose();
  });

  it("isolates the same chat id on different window bridges", async () => {
    const windows = [0, 1].map(() => bridge(() => ({ version: 0, snapshot: { ...head(), events: [] } })));
    const feeds = windows.map(({ value }) => new StructuredChatFeed("c", { bridge: value }));
    for (const feed of feeds) feed.subscribe(vi.fn());
    await flush();
    windows[1].push({ chatId: "c", version: 1, head: head("working") });
    expect(feeds.map((feed) => feed.getSnapshot().status)).toEqual(["idle", "working"]);
    feeds[1].dispose();
    expect(windows.map((ipc) => ipc.listening())).toEqual([true, false]);
    feeds[0].dispose();
  });

  it("bounds a stalled read, resyncs once and replays newer approvals and rows in version order", async () => {
    let release!: (result: { version: number; snapshot: ChatSnapshot }) => void;
    const ipc = bridge(() => new Promise((resolve) => { release = resolve; }));
    const feed = new StructuredChatFeed("c", { bridge: ipc.value });
    const seen: ChatSnapshot[] = [];
    feed.subscribe((snapshot) => seen.push(snapshot));
    for (let version = 1; version <= 1000; version++) {
      ipc.push({ chatId: "c", version, head: head("working"), upsert: [{ id: "stream", kind: "assistant", text: String(version) }] });
    }
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    release({ version: 0, snapshot: { ...head(), events: [] } });
    await flush();
    expect(ipc.invoke).toHaveBeenCalledTimes(2);
    expect(seen).toHaveLength(1);
    const prompt: ChatSnapshot["prompt"] = { id: "review", kind: "permission", title: "Approve?", options: [{ id: "ok", label: "Yes" }] };
    ipc.push({ chatId: "c", version: 1002, head: { ...head("waiting"), prompt }, upsert: [{ id: "b", kind: "notice", text: "review" }] });
    ipc.push({ chatId: "c", version: 1001, head: head("working"), remove: ["old"], prepend: [{ id: "a", kind: "user", text: "go" }] });
    release({ version: 1000, snapshot: { ...head("working"), events: [
      { id: "old", kind: "notice", text: "obsolete" }, { id: "stream", kind: "assistant", text: "1000" },
    ] } });
    await flush();
    expect(seen.map((snapshot) => snapshot.status)).toEqual(["starting", "working", "working", "waiting"]);
    expect(feed.getSnapshot().events.map((row) => row.id)).toEqual(["a", "stream", "b"]);
    expect(feed.getSnapshot().prompt).toEqual(prompt);
    expect(ipc.invoke).toHaveBeenCalledTimes(2);
    feed.dispose();
  });

  it("honors a reset and removal even if the overflowing snapshot can no longer be fetched", async () => {
    const ipc = bridge(async () => { throw new Error("forgotten"); });
    const feed = new StructuredChatFeed("c", { bridge: ipc.value });
    feed.subscribe(vi.fn());
    for (let version = 1; version <= 600; version++) ipc.push({ chatId: "c", version, head: head("working") });
    ipc.push({ chatId: "c", version: 601, head: head(), reset: { ...head(), events: [{ id: "kept", kind: "user", text: "ok" }] } });
    ipc.push({ chatId: "c", version: 602, removed: true, head: head("stopped") });
    await flush();
    expect(feed.getSnapshot()).toMatchObject({ status: "stopped", events: [{ id: "kept" }] });
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    feed.dispose();
  });

  it("does not replay a partial queue against a stale retry or keep issuing snapshot requests", async () => {
    const ipc = bridge(() => ({ version: 0, snapshot: { ...head(), events: [] } }));
    const feed = new StructuredChatFeed("c", { bridge: ipc.value });
    feed.subscribe(vi.fn());
    for (let version = 1; version <= 600; version++) ipc.push({ chatId: "c", version, head: head("working") });
    await flush();
    expect(ipc.invoke).toHaveBeenCalledTimes(2);
    expect(feed.getSnapshot().status).toBe("unavailable");
    ipc.push({ chatId: "c", version: 601, head: head(), reset: { ...head(), events: [] } });
    expect(feed.getSnapshot().status).toBe("idle");
    feed.dispose();
  });

  it("shows a starting chat at once, then the snapshot, then each patch in order", async () => {
    const ipc = bridge(() => ({ version: 3, snapshot: { ...head(), events: [{ id: "a", kind: "user", text: "hi" }] } }));
    const feed = new StructuredChatFeed("c", { agent: "codex", bridge: ipc.value });
    const seen: ChatSnapshot[] = [];
    feed.subscribe((snapshot) => seen.push(snapshot));
    expect(seen[0]).toMatchObject({ agent: "codex", status: "starting", events: [] });
    await flush();
    expect(seen.at(-1)!.events).toHaveLength(1);
    ipc.push({ chatId: "other", version: 4, head: head("working") });
    ipc.push({ chatId: "c", version: 3, head: head("working") });
    expect(seen).toHaveLength(2);
    ipc.push({ chatId: "c", version: 4, head: head("working"), upsert: [{ id: "b", kind: "assistant", text: "Hel" }] });
    ipc.push({ chatId: "c", version: 5, head: head("working"), upsert: [{ id: "b", kind: "assistant", text: "Hello" }] });
    expect(seen.at(-1)).toMatchObject({ status: "working", events: [{ id: "a" }, { id: "b", text: "Hello" }] });
    feed.dispose();
    expect(ipc.listening()).toBe(false);
  });

  it("keeps patches that arrive while the snapshot is taken, and takes a new snapshot after a gap", async () => {
    let release!: () => void;
    let version = 1;
    const ipc = bridge(() => new Promise((resolve) => { release = () => resolve({ version, snapshot: { ...head(), events: [{ id: "a", kind: "user", text: "hi" }] } }); }));
    const feed = new StructuredChatFeed("c", { bridge: ipc.value });
    const seen: ChatSnapshot[] = [];
    feed.subscribe((snapshot) => seen.push(snapshot));
    ipc.push({ chatId: "c", version: 1, head: head(), upsert: [{ id: "a", kind: "user", text: "hi" }] });
    ipc.push({ chatId: "c", version: 2, head: head("working"), upsert: [{ id: "b", kind: "assistant", text: "yo" }] });
    release();
    await flush();
    expect(seen.at(-1)!.events.map((event) => event.id)).toEqual(["a", "b"]);
    version = 9;
    ipc.push({ chatId: "c", version: 5, head: head() });
    await flush();
    release();
    await flush();
    expect(ipc.invoke.mock.calls.filter(([channel]) => channel === ipcChannels.structuredChatSnapshot)).toHaveLength(2);
    expect(seen.at(-1)!.events.map((event) => event.id)).toEqual(["a"]);
  });

  it("sends, answers, stops and pages through main, with errors the user can read", async () => {
    const ipc = bridge(() => ({ version: 0, snapshot: { ...head(), events: [] } }));
    const feed = new StructuredChatFeed("c", { bridge: ipc.value });
    await feed.send("hi", [{ name: "a.png", mimeType: "image/png", data: "AAAA" }]);
    await feed.answer("prompt-1", ["accept"]);
    await feed.stop();
    await feed.loadEarlier();
    expect(ipc.invoke.mock.calls).toEqual([
      [ipcChannels.structuredChatSend, { chatId: "c", text: "hi", images: [{ name: "a.png", mimeType: "image/png", data: "AAAA" }] }],
      [ipcChannels.structuredChatAnswer, { chatId: "c", promptId: "prompt-1", optionIds: ["accept"] }],
      [ipcChannels.structuredChatInterrupt, { chatId: "c" }],
      [ipcChannels.structuredChatLoadEarlier, { chatId: "c" }],
    ]);
    await expect(feed.send("fail")).rejects.toThrow(/^Codex 已停止$/u);
  });

  it("applies removed, prepended and changed rows", () => {
    const rows = applyRows([{ id: "a", kind: "user", text: "1" }, { id: "b", kind: "assistant", text: "2" }], {
      remove: ["a"], prepend: [{ id: "z", kind: "user", text: "0" }], upsert: [{ id: "b", kind: "assistant", text: "2!" }, { id: "c", kind: "notice", text: "3" }],
    });
    expect(rows.map((row) => `${row.id}:${row.text}`)).toEqual(["z:0", "b:2!", "c:3"]);
  });

  it("fits oversized images to the structured-chat 5 MB limit and rejects images that cannot fit", async () => {
    const small = { name: "small.png", mimeType: "image/png", data: "iVBORw==" };
    await expect(fitStructuredChatImage(small, 100)).resolves.toBe(small);

    const big = { name: "big.png", mimeType: "image/png", data: Buffer.alloc(120, 7).toString("base64") };
    const shrunk = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const encode = vi.fn(async (_scale: number, type: "image/png" | "image/jpeg") =>
      type === "image/png" ? new Blob([new Uint8Array(110)], { type }) : new Blob([shrunk], { type }));
    await expect(fitStructuredChatImage(big, 100, encode)).resolves.toEqual({
      name: "big.png",
      mimeType: "image/jpeg",
      data: Buffer.from(shrunk).toString("base64"),
    });

    const ipc = bridge(() => ({ version: 0, snapshot: { ...head(), events: [] } }));
    const overFiveMb = Buffer.alloc(MAX_STRUCTURED_CHAT_IMAGE_BYTES + 16, 1).toString("base64");
    await expect(createStructuredChat({
      hostId: "host-1",
      agent: "claude",
      prompt: "hi",
      images: [{ name: "huge.png", mimeType: "image/png", data: overFiveMb }],
    }, ipc.value)).rejects.toThrow("每张上限 5 MB");
    expect(ipc.invoke).not.toHaveBeenCalled();
  });
});
