import { appendFile, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AcpTranscriptStore } from "./acp-transcript-store";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length) {
    const dir = dirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("AcpTranscriptStore", () => {
  it("pages past a user bubble whose thumbnails exceed a page", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-thumbnails-"));
    dirs.push(dir);
    const store = new AcpTranscriptStore(dir);
    const file = { id: "a", name: "a.png", kind: "image", category: "image", sizeBytes: 40,
      thumbnailDataUrl: "data:image/png;base64," + "a".repeat(80_000) } as const;
    await store.append("chat", 1, [
      { kind: "user", id: "first", text: "hello" },
      { kind: "user", id: "second", text: "", attachments: Array(4).fill(file) },
      { kind: "assistant", id: "last", text: "ok" },
    ]);
    const last = await store.readPage("chat", 1);
    const earlier = await store.readPage("chat", 1, { beforeOffset: last.startOffset });
    expect(earlier.events.at(-1)?.attachments).toHaveLength(4);
    expect(earlier.startOffset).toBeLessThan(last.startOffset);
  });

  it("appends with 0o600 permissions, repairs torn tail lines, paginates backwards, and prunes orphans", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acp-transcript-"));
    dirs.push(dir);
    const store = new AcpTranscriptStore(dir);

    // 16 events ~700 bytes each => >11 KB total, so a 4 KB page window splits into multiple pages.
    const events = Array.from({ length: 16 }, (_, idx) => ({
      id: `evt-${idx + 1}`,
      kind: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      text: `Message number ${idx + 1} with payload ${"x".repeat(650)}`,
      at: `2026-12-22T10:${String(idx).padStart(2, "0")}:00.000Z`,
    }));

    await store.append("chat-a", 1, events);
    const filePath = store.segmentFile("chat-a", 1);
    const info = await stat(filePath);
    expect(info.mode & 0o777).toBe(0o600);

    // Simulate a crash-torn trailing JSON line.
    await appendFile(filePath, '{"v":1,"event":{"id":"torn","kind":"assistant"', "utf8");
    await store.repairTail(filePath);

    // Reverse byte-offset pagination returns newest page first, then older pages until startOffset === 0.
    const collected: string[] = [];
    let beforeOffset: number | undefined;
    let pages = 0;
    while (true) {
      const page = await store.readPage("chat-a", 1, { beforeOffset, maxBytes: 4_096 });
      pages += 1;
      collected.unshift(...page.events.map((e) => e.id));
      if (!page.hasEarlier) break;
      beforeOffset = page.startOffset;
    }
    expect(pages).toBeGreaterThanOrEqual(2);
    expect(collected).toEqual(events.map((e) => e.id));

    // Orphan pruning keeps live chats and removes deleted/unknown chat folders.
    await store.append("chat-orphan", 1, [events[0]!]);
    const removed = await store.pruneOrphans(new Set(["chat-a"]));
    expect(removed).toBe(1);
    expect((await store.readPage("chat-orphan", 1)).events).toEqual([]);
    expect((await store.readPage("chat-a", 1)).events.length).toBe(16);
  });
});

it("makes progress over a single oversized last artifact, and repairs a torn oversized tail", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-big-"));
  dirs.push(dir);
  const store = new AcpTranscriptStore(dir);
  const huge = { id: "tool", kind: "tool" as const, text: "大".repeat(130_000) };
  const earlier = { id: "user", kind: "user" as const, text: "question" };
  await store.append("test", 1, [earlier, huge]);
  const file = store.segmentFile("test", 1);
  const { size } = await stat(file);
  const page = await store.readPage("test", 1);
  expect(page.startOffset).toBeGreaterThan(0);
  expect(page.startOffset).toBeLessThan(size);
  expect(page.events).toEqual([huge]);
  expect((await store.readPage("test", 1, { beforeOffset: page.startOffset })).events).toEqual([earlier]);
  await appendFile(file, "x".repeat(300_000));
  await store.repairTail(file);
  expect((await stat(file)).size).toBe(size);
  await store.append("test", 1, [{ ...huge, text: "done" }]);
  expect((await store.readPage("test", 1, { maxBytes: 1_000_000 })).events).toEqual([earlier, { ...huge, text: "done" }]);
});

it("atomically bounds and isolates active JSON, rejects stale writers and keeps the journal separate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-active-"));
  dirs.push(dir);
  const store = new AcpTranscriptStore(dir);
  const active = { generation: 3, turnSeq: 4, events: Array.from({ length: 500 }, (_, i) => ({
    kind: "assistant" as const, text: "x".repeat(15000), id: String(i),
  })) };
  await store.writeActiveTurnSnapshot("c", 1, active);
  const info = await stat(store.activeFile("c", 1));
  expect(info.mode & 0o777).toBe(0o600);
  expect(info.size).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect((await store.readPage("c", 1)).events).toEqual([]);
  await store.writeActiveTurnSnapshot("c", 1, { ...active, turnSeq: 1 }, () => false);
  const saved = await store.readActiveTurnSnapshot("c", 1);
  expect(saved?.turnSeq).toBe(4);
  expect(saved?.events.length).toBeLessThanOrEqual(256);
  expect(saved?.events.at(-1)?.id).toBe("499");
  expect(await store.readActiveTurnSnapshot("c", 2)).toBeUndefined();
  await store.clearActiveTurnSnapshot("c", 1);
  expect(await store.readActiveTurnSnapshot("c", 1)).toBeUndefined();
});
