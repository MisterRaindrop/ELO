import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StructuredChatLedger } from "./structured-chat-ledger";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length) {
    const dir = dirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("StructuredChatLedger", () => {
  it("tracks ordered segments, durable submissions, persistent queues, state, and tombstones across restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sc-ledger-"));
    dirs.push(dir);
    const dbPath = join(dir, "structured-chat-ledger.sqlite");

    const ledger1 = new StructuredChatLedger(dbPath);
    const seg1 = ledger1.ensureInitialSegment({
      chatId: "chat-1",
      hostId: "local",
      agent: "antigravity",
      startedAt: "2026-12-22T10:00:00.000Z",
    });
    expect(seg1.seq).toBe(1);
    expect(seg1.transcriptSource).toBe("local-jsonl");

    ledger1.updateSegmentSessionId("chat-1", 1, "acp-sess-1");
    ledger1.createSubmission({
      chatId: "chat-1",
      clientMessageId: "msg-1",
      segmentSeq: 1,
      displayText: "Inspect workspace",
      handoffPending: true,
      now: "2026-12-22T10:01:00.000Z",
    });
    expect(ledger1.getLatestUnfinishedSubmission("chat-1")?.status).toBe("not_sent");

    ledger1.updateSubmissionStatus("chat-1", "msg-1", "sent_unknown", { now: "2026-12-22T10:01:01.000Z" });
    expect(ledger1.getLatestUnfinishedSubmission("chat-1")).toMatchObject({
      clientMessageId: "msg-1",
      status: "sent_unknown",
      handoffPending: true,
    });

    ledger1.saveQueue(
      "chat-1",
      [
        {
          id: "q-1",
          text: "Then switch to Codex",
          images: [],
          createdAt: "2026-12-22T10:01:02.000Z",
          target: { agent: "codex", model: "gpt-5.4", effort: "high" },
        },
      ],
      true,
      "interrupted",
    );
    ledger1.upsertState("chat-1", {
      model: "gemini-3-pro",
      effort: "high",
      permission: "auto",
      lastContextUsage: { usedTokens: 12000, maxTokens: 128000 },
      stopReason: "user_closed",
    });
    ledger1.close();

    // Reopen from disk to verify persistence.
    const ledger2 = new StructuredChatLedger(dbPath);
    const reloadedSeg = ledger2.getActiveSegment("chat-1");
    expect(reloadedSeg?.providerSessionId).toBe("acp-sess-1");

    const queue = ledger2.loadQueue("chat-1");
    expect(queue.paused).toBe(true);
    expect(queue.pauseReason).toBe("interrupted");
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0]!.target).toEqual({ agent: "codex", model: "gpt-5.4", effort: "high" });

    const state = ledger2.getState("chat-1");
    expect(state).toMatchObject({
      model: "gemini-3-pro",
      effort: "high",
      permission: "auto",
      lastContextUsage: { usedTokens: 12000, maxTokens: 128000 },
      stopReason: "user_closed",
    });

    // Advance segment (cross-agent switch).
    const seg2 = ledger2.openSegment({
      chatId: "chat-1",
      hostId: "local",
      agent: "codex",
      transcriptSource: "native",
      startedAt: "2026-12-22T10:05:00.000Z",
    });
    expect(seg2.seq).toBe(2);
    expect(seg2.transcriptSource).toBe("native");
    expect(ledger2.listSegments("chat-1")[0]!.endedAt).toBe("2026-12-22T10:05:00.000Z");

    // Soft-delete tombstone.
    ledger2.markDeleted("chat-1", "2026-12-22T10:10:00.000Z");
    expect(ledger2.isDeleted("chat-1")).toBe(true);
    expect(ledger2.loadQueue("chat-1").items).toEqual([]);
    ledger2.close();
  });
});
