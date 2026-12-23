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
