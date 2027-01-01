import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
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
  it("migrates v5 chats and retains live commands, including an explicit empty list", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sc-context-"));
    dirs.push(dir);
    const file = join(dir, "chat.sqlite");
    const old = new StructuredChatLedger(file);
    old.upsertState("c", { lastContextUsage: { usedTokens: 123 } });
    old.db.exec(`ALTER TABLE chat_state DROP COLUMN available_commands_json;
      ALTER TABLE chat_state DROP COLUMN pending_handoff;
      PRAGMA user_version = 5;`);
    old.close();
    const ledger = new StructuredChatLedger(file);
    const commands = [{ name: "plan", description: "Plan", inputHint: "<task>" }, { name: "kb-new" }];
    try {
      expect(ledger.getState("c")?.lastContextUsage?.usedTokens).toBe(123);
      expect(ledger.getState("c")?.availableCommands).toBeUndefined();
      ledger.upsertState("c", { availableCommands: commands, pendingHandoff: "summary" });
      ledger.upsertState("c", { lastContextUsage: { usedTokens: 4 } });
      ledger.upsertState("empty", { availableCommands: [] });
    } finally {
      ledger.close();
    }
    const reopened = new StructuredChatLedger(file);
    try {
      expect(reopened.getState("c")).toMatchObject({ availableCommands: commands, pendingHandoff: "summary", lastContextUsage: { usedTokens: 4 } });
      expect(reopened.getState("empty")?.availableCommands).toEqual([]);
      reopened.db.exec("UPDATE chat_state SET available_commands_json = 'bad json'");
      expect(reopened.getState("c")?.availableCommands).toBeUndefined();
    } finally {
      reopened.close();
    }
  });

  it.each(["not_sent", "rejected", "sent_unknown", "accepted", "completed"] as const)(
    "updates recovery content on retry only when safe (previous status %s)", (status) => {
      const ledger = new StructuredChatLedger(":memory:");
      try {
        const key = { chatId: "a", clientMessageId: "q" };
        const original = ledger.createSubmission({
          ...key, segmentSeq: 1, displayText: "A", handoffPending: true, status, now: "first",
        }).submission;
        const retry = ledger.createSubmission({
          ...key, segmentSeq: 2, displayText: "B", handoffPending: false, now: "retry",
        });
        const expected = status === "not_sent" || status === "rejected" ? {
          ...key, segmentSeq: 2, displayText: "B", handoffPending: false,
          status: "not_sent", createdAt: "first", updatedAt: "retry",
        } : original;
        expect(retry).toEqual({ submission: expected, created: false });
        expect(ledger.getSubmission("a", "q")).toEqual(expected);
      } finally {
        ledger.close();
      }
    },
  );

  it("migrates legacy inline images atomically and keeps content shared across queues", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sc-migration-"));
    dirs.push(dir);
    const file = join(dir, "ledger.sqlite");
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      PRAGMA user_version = 2;
      CREATE TABLE chat_state (chat_id TEXT PRIMARY KEY, model TEXT, effort TEXT, permission TEXT,
        last_context_usage_json TEXT, stop_reason TEXT, queue_paused INTEGER, queue_pause_reason TEXT,
        relay_placement_json TEXT, last_acked_seq INTEGER, deleted_at TEXT, updated_at TEXT);
      CREATE TABLE chat_queue_items (chat_id TEXT, id TEXT, position INTEGER, text TEXT, images_json TEXT DEFAULT '[]',
        target_json TEXT, created_at TEXT, PRIMARY KEY(chat_id, id));
      INSERT INTO chat_state(chat_id, queue_paused, queue_pause_reason) VALUES ('a', 1, 'paused');
    `);
    const image = { name: "one", mimeType: "image/png", data: "AA==" };
    const other = { ...image, name: "two", mimeType: "image/jpeg" };
    const insert = legacy.prepare("INSERT INTO chat_queue_items VALUES(?, 'q', 0, 'text', ?, NULL, 'now')");
    insert.run("a", JSON.stringify([image, other]));
    insert.run("b", "broken");
    legacy.close();
    expect(() => new StructuredChatLedger(file)).toThrow("迁移");
    const repair = new DatabaseSync(file);
    expect(repair.prepare("PRAGMA user_version").get()?.user_version).toBe(2);
    expect(repair.prepare("SELECT images_json FROM chat_queue_items WHERE chat_id = 'a'").get()?.images_json)
      .toBe(JSON.stringify([image, other]));
    repair.prepare("UPDATE chat_queue_items SET images_json = ? WHERE chat_id = 'b'").run(JSON.stringify([other]));
    repair.close();

    const ledger = new StructuredChatLedger(file);
    try {
      expect(ledger.loadQueue("a")).toMatchObject({ paused: true, pauseReason: "paused", items: [{ images: [image, other] }] });
      const count = () => ledger.db.prepare("SELECT count(*) AS n FROM chat_attachments").get()?.n;
      expect(count()).toBe(1);
      ledger.markDeleted("a");
      expect(ledger.loadQueue("b").items[0].images).toEqual([other]);
      expect(count()).toBe(1);
      ledger.removeItem("b", "q");
      expect(count()).toBe(0);
      expect(ledger.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      ledger.close();
    }
  });

  it("inserts exactly 50 messages for 50 appends and moves or merges references without rewriting images", () => {
    const ledger = new StructuredChatLedger(":memory:");
    try {
      ledger.db.exec(`
        CREATE TEMP TABLE writes(kind TEXT);
        CREATE TEMP TRIGGER appended AFTER INSERT ON chat_queue_items BEGIN INSERT INTO writes VALUES ('insert'); END;
        CREATE TEMP TRIGGER touched AFTER UPDATE ON chat_queue_items BEGIN INSERT INTO writes VALUES ('update'); END;
        CREATE TEMP TRIGGER removed AFTER DELETE ON chat_queue_items BEGIN INSERT INTO writes VALUES ('delete'); END;
        CREATE TEMP TRIGGER saved AFTER INSERT ON chat_attachments BEGIN INSERT INTO writes VALUES ('image'); END;
      `);
      const data = Buffer.alloc(256 * 1024, 1).toString("base64");
      const images = Array.from({ length: 50 }, (_, index) => ({ data, name: String(index), mimeType: "image/png" }));
      images.forEach((image) => ledger.enqueueItem("a", { id: image.name, text: "text", createdAt: "now", images: [image] }));
      ledger.updateItemText("a", "0", "edited");
      ledger.moveItem("a", "49", 1);
      ledger.updateQueueState("a", true, "paused");
      expect(ledger.db.prepare("SELECT kind, count(*) n FROM writes GROUP BY kind ORDER BY kind").all()).toEqual([
        { kind: "image", n: 1 }, { kind: "insert", n: 50 }, { kind: "update", n: 2 },
      ]);
      const order = images.map((image) => image.name);
      order.splice(1, 0, order.pop()!);
      for (let i = 0; i < 32; i += 1) {
        const last = order.pop()!;
        ledger.moveItem("a", last, 1);
        order.splice(1, 0, last);
      }
      const result = ledger.loadQueue("a");
      expect(result.items.map((item) => item.id)).toEqual(order);
      expect(result.items[0].text).toBe("edited");
      const combined = { id: "combined", text: "new", createdAt: "now", images: result.items.flatMap((item) => item.images) };
      ledger.combineItems("a", combined);
      expect(ledger.loadQueue("a")).toMatchObject({ items: [combined], paused: false });
      expect(ledger.db.prepare("SELECT count(*) n FROM writes WHERE kind = 'image'").get()?.n).toBe(1);
      expect(ledger.db.prepare("SELECT source_id FROM chat_queue_merge_sources WHERE chat_id = 'a' AND combined_id = 'combined' ORDER BY ordinal")
        .all().map((row) => row.source_id)).toEqual(order);
      ledger.markDeleted("a");
      expect(ledger.db.prepare("SELECT count(*) n FROM chat_queue_merge_sources").get()?.n).toBe(0);
      expect(ledger.db.prepare("SELECT count(*) n FROM chat_attachments").get()?.n).toBe(0);
    } finally {
      ledger.close();
    }
  });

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

    ledger1.transaction(() => {
      ledger1.enqueueItem("chat-1", {
        id: "q-1",
        text: "Then switch to Codex",
        images: [],
        createdAt: "2026-12-22T10:01:02.000Z",
        target: { agent: "codex", model: "gpt-5.4", effort: "high" },
      });
      ledger1.updateQueueState("chat-1", true, "interrupted");
    });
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

  it("rolls back combineItems when source attachment count does not match merged payload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "elo-ledger-combine-"));
    dirs.push(dir);
    const dbPath = join(dir, "ledger.sqlite");
    const ledger = new StructuredChatLedger(dbPath);
    const makeImg = (i: number) => ({ name: `img-${i}.png`, mimeType: "image/png", data: Buffer.from(`data-${i}`).toString("base64") });
    ledger.enqueueItem("chat-overflow", {
      id: "q1",
      text: "part 1",
      images: Array.from({ length: 16 }, (_, i) => makeImg(i)),
      createdAt: "2026-12-26T00:00:00.000Z",
    });
    ledger.enqueueItem("chat-overflow", {
      id: "q2",
      text: "part 2",
      images: Array.from({ length: 15 }, (_, i) => makeImg(16 + i)),
      createdAt: "2026-12-26T00:00:01.000Z",
    });

    // Truncated 30-image merge must reject and preserve all 31 source attachments.
    expect(() =>
      ledger.combineItems("chat-overflow", {
        id: "q-combined",
        text: "part 1\n\npart 2",
        images: Array.from({ length: 30 }, (_, i) => makeImg(i)),
        createdAt: "2026-12-26T00:00:02.000Z",
      }),
    ).toThrow(/附件数量不一致/);

    const loaded = ledger.loadQueue("chat-overflow");
    expect(loaded.items).toHaveLength(2);
    expect(loaded.items[0]!.images).toHaveLength(16);
    expect(loaded.items[1]!.images).toHaveLength(15);
    ledger.close();
  });
});
