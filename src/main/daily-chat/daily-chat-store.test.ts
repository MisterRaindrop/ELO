import { randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DailyChatRecord, DailyChatTranscriptEntry, DailyChatTranscriptUserEntry } from "../../shared/daily-chat";
import { DailyChatStore } from "./daily-chat-store";

const START = "2026-12-01T10:00:00.000Z";

function record(fields: Partial<DailyChatRecord> = {}): DailyChatRecord {
  return {
    id: randomUUID(), driver: "codex", binding: { kind: "cli", provider: "codex", accountId: "system" },
    draftId: randomUUID(), title: "Test chat", pinned: false, createdAt: START, updatedAt: START,
    lastReplySeq: 0, readReplySeq: 0, ...fields,
  };
}

function first(chat: DailyChatRecord, text = "Test question"): DailyChatTranscriptUserEntry {
  return { kind: "user", state: "accepted", text, turnId: randomUUID(), clientMessageId: randomUUID(), draftId: chat.draftId, attempt: 1, at: START };
}

function complete(message: DailyChatTranscriptUserEntry, attempt = 1): DailyChatTranscriptEntry {
  return {
    kind: "assistant", state: "completed", turnId: message.turnId, clientMessageId: message.clientMessageId, attempt, at: START,
    events: [{ id: `${message.turnId}:assistant`, kind: "assistant", text: "回答" }],
  };
}

describe("DailyChatStore", () => {
  let userData: string;
  let root: string;
  let index: string;
  let store: DailyChatStore;
  const transcript = (chat: DailyChatRecord) => join(root, "transcripts", `${chat.id}.jsonl`);

  beforeEach(async () => {
    userData = await realpath(await mkdtemp(join(tmpdir(), "daily-chat-store-test-")));
    root = join(userData, "daily-chats");
    index = join(root, "index.json");
    store = new DailyChatStore(userData);
    await store.initialize();
  });

  afterEach(async () => {
    await rm(userData, { recursive: true, force: true });
  });

  it("indexes client IDs per chat across appends, metadata updates, overlapping retries and deletion", async () => {
    const a = record();
    const b = record();
    const initial = first(a, "长消息".repeat(40_000));
    const other = { ...first(b), clientMessageId: initial.clientMessageId };
    const next = first(a);
    await store.createRecord(a, initial);
    await store.createRecord(b, other);
    const rows = [initial, complete(initial), next, complete(next), complete(initial, 2)];
    await store.updateRecord(a.id, { pinned: true });
    const parse = vi.spyOn(JSON, "parse");
    try {
      await store.appendTranscript(a.id, rows.slice(1));
      expect(await store.findTurnId(a.id.toUpperCase(), initial.clientMessageId)).toBe(initial.turnId);
      expect(await store.findTurnId(b.id, initial.clientMessageId)).toBe(other.turnId);
      expect(await store.findTurnId(a.id, next.clientMessageId)).toBe(next.turnId);
      expect(await store.findTurnId(a.id, "not-sent")).toBeUndefined();
      expect(await store.findTurn(a.id, { clientMessageId: "new" })).toEqual([]);
      expect(parse).not.toHaveBeenCalled();
      expect(await store.findTurn(a.id, { turnId: next.turnId })).toEqual(rows.slice(2, 4));
      expect(parse).toHaveBeenCalledTimes(2);
    } finally { parse.mockRestore(); }
    expect(await store.findTurn(a.id, { clientMessageId: initial.clientMessageId })).toEqual([initial, rows[1], rows[4]]);
    await store.deleteRecord(a.id, async () => {
      expect(await store.findTurnId(a.id, initial.clientMessageId)).toBeUndefined();
    });
    expect(await store.findTurnId(b.id, other.clientMessageId)).toBe(other.turnId);
  });

  it("discards staged offsets on a partial append and repairs the tail before the next write", async () => {
    const chat = record();
    const initial = first(chat);
    const next = first(chat);
    await store.createRecord(chat, initial);
    const handle = await open(transcript(chat), "r");
    const prototype = Object.getPrototypeOf(handle) as typeof handle;
    await handle.close();
    const append = vi.spyOn(prototype, "appendFile").mockImplementationOnce(async function (this: typeof handle) {
      await this.write(JSON.stringify(complete(initial)) + "\n{\"kind\":");
      throw new Error("partial append");
    });
    try {
      await expect(store.appendTranscript(chat.id, [complete(initial), next])).rejects.toThrow("partial append");
    } finally { append.mockRestore(); }
    expect(await store.findTurnId(chat.id, next.clientMessageId)).toBeUndefined();
    expect(await store.findTurn(chat.id, { turnId: initial.turnId })).toEqual([initial, complete(initial)]);
    await store.appendTranscript(chat.id, [next]);
    expect(await store.findTurnId(chat.id, next.clientMessageId)).toBe(next.turnId);
    expect((await store.readTranscript(chat.id)).entries).toEqual([initial, complete(initial), next]);
  });

  it("rebuilds cold IDs once, never treats a page as the full index and notices external rewrites and repairs", async () => {
    const chat = record();
    const original = first(chat);
    const repeated = { ...first(chat), clientMessageId: original.clientMessageId };
    await store.createRecord(chat, original);
    await store.appendTranscript(chat.id, [complete(original), repeated, complete(repeated)]);
    const restarted = new DailyChatStore(userData);
    await restarted.readTranscript(chat.id, { limit: 1 });
    expect(await restarted.findTurnId(chat.id, repeated.clientMessageId)).toBe(original.turnId);
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(await restarted.findTurnId(chat.id, "missing")).toBeUndefined();
      expect(parse).not.toHaveBeenCalled();
    } finally { parse.mockRestore(); }
    const replacement = first(chat, "替换");
    await writeFile(transcript(chat), JSON.stringify(replacement) + "\n{broken");
    expect(await restarted.findTurnId(chat.id, original.clientMessageId)).toBeUndefined();
    expect(await restarted.findTurnId(chat.id, replacement.clientMessageId)).toBe(replacement.turnId);
    const last = first(chat);
    await restarted.appendTranscript(chat.id, [complete(replacement), last]);
    expect(await restarted.findTurn(chat.id, { turnId: last.turnId })).toEqual([last]);
    await writeFile(transcript(chat), JSON.stringify(original));
    expect((await restarted.readTranscript(chat.id)).entries).toEqual([original]);
    await restarted.appendTranscript(chat.id, [complete(original)]);
    expect(await restarted.findTurnId(chat.id, last.clientMessageId)).toBeUndefined();
    expect(await restarted.findTurn(chat.id, { turnId: original.turnId })).toEqual([original, complete(original)]);
  });

  it("commits the transcript before publishing the record and atomically keeps the prior index", async () => {
    const a = record();
    const message = first(a);
    // Force the publishing step to fail after the first-message file was written.
    await mkdir(index);
    await expect(store.createRecord(a, message)).rejects.toThrow("Unsafe daily chat path");
    expect(JSON.parse(await readFile(transcript(a), "utf8"))).toEqual(message);
    expect(await store.getRecord(a.id)).toBeUndefined();
    await rm(index, { recursive: true });
    await store.createRecord(a, message);
    expect((await store.readTranscript(a.id)).entries).toEqual([message]);

    const previous = await open(index, "r");
    try {
      await store.updateRecord(a.id, { title: "New title" });
      const oldContents = await previous.readFile("utf8");
      expect(JSON.parse(oldContents)).toEqual({ schemaVersion: 1, records: [a] });
      expect(await readFile(`${index}.bak`, "utf8")).toBe(oldContents);
      expect(JSON.parse(await readFile(index, "utf8")).records[0].title).toBe("New title");
      expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally { await previous.close(); }
  });

  it.each(["{broken", '{"schemaVersion":1,"records":[{}]}'])("restores a readable backup over a bad primary %s", async (badIndex) => {
    const a = record();
    const message = first(a);
    await store.createRecord(a, message);
    await store.appendTranscript(a.id, [complete(message)]);
    await store.updateRecord(a.id, { title: "After backup" });
    const backup = await readFile(`${index}.bak`, "utf8");
    await writeFile(index, badIndex);
    const recovered = new DailyChatStore(userData);
    await recovered.initialize();
    expect(await recovered.getRecord(a.id)).toEqual(a);
    expect(await readFile(index, "utf8")).toBe(backup);
    expect(await readFile(`${index}.bak`, "utf8")).toBe(backup);
    expect((await recovered.readTranscript(a.id)).entries).toEqual([message, complete(message)]);
  });

  it("filters a tombstoned record out of a fallback index and cleans its leftovers on restart", async () => {
    const keep = record();
    const gone = record();
    await store.createRecord(keep, first(keep));
    await store.createRecord(gone, first(gone));
    const scratch = await store.ensureScratch(gone.id);
    await writeFile(join(scratch, "child.txt"), "child data");
    await expect(store.deleteRecord(gone.id, async () => { throw new Error("Exit pending"); })).rejects.toThrow("Exit pending");
    expect(await readFile(join(scratch, "child.txt"), "utf8")).toBe("child data");
    expect(JSON.parse(await readFile(`${index}.bak`, "utf8")).records.map((row: DailyChatRecord) => row.id)).toContain(gone.id);
    await writeFile(index, "{");

    const restarted = new DailyChatStore(userData);
    expect((await restarted.listRecords()).map((row) => row.id)).toEqual([keep.id]);
    await expect(lstat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(transcript(gone))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(restarted.createRecord(gone, first(gone))).rejects.toThrow("already used");
  });

  it("repairs a broken JSONL tail, drops a half-created orphan and records interruption once", async () => {
    const a = record();
    const message = first(a, "保留这条消息");
    const orphan = record();
    await store.createRecord(a, message);
    await appendFile(transcript(a), '{"kind":"assis');
    await writeFile(transcript(orphan), JSON.stringify(first(orphan)) + "\n");
    const now = () => new Date("2026-12-04T10:00:00.000Z");
    const restarted = new DailyChatStore(userData, { now });
    expect(await restarted.findTurnId(a.id, message.clientMessageId)).toBe(message.turnId);
    const recovered = await restarted.findTurn(a.id, { turnId: message.turnId });
    expect(recovered).toEqual([message, {
      kind: "turn-meta", state: "interrupted", turnId: message.turnId, clientMessageId: message.clientMessageId,
      attempt: 1, at: now().toISOString(),
    }]);
    expect((await new DailyChatStore(userData).readTranscript(a.id)).entries).toEqual(recovered);
    expect(await readFile(transcript(a), "utf8")).toBe(recovered.map((entry) => JSON.stringify(entry) + "\n").join(""));
    await expect(lstat(transcript(orphan))).rejects.toMatchObject({ code: "ENOENT" });
    await restarted.appendTranscript(a.id, [complete(message, 2)]);
    expect(await restarted.findTurn(a.id, { clientMessageId: message.clientMessageId })).toEqual([...recovered, complete(message, 2)]);
  });

  it("keeps a complete final JSON entry that was missing its newline", async () => {
    const chat = record();
    const user = first(chat);
    const answer = complete(user);
    await store.createRecord(chat, user);
    await appendFile(transcript(chat), JSON.stringify(answer));
    const restarted = new DailyChatStore(userData);
    expect((await restarted.readTranscript(chat.id)).entries).toEqual([user, answer]);
    expect((await readFile(transcript(chat), "utf8")).endsWith("\n")).toBe(true);
  });

  it("validates UUIDs before every path operation and rejects symlinked chat paths", async () => {
    const a = record();
    const invalid = "../../outside";
    const wait = vi.fn(async () => {});
    for (const operation of [
      () => store.createRecord({ ...a, id: invalid }, first(a)),
      () => store.getRecord(invalid), () => store.updateRecord(invalid, {}),
      () => store.appendTranscript(invalid, []), () => store.readTranscript(invalid),
      () => store.findTurn(invalid, { turnId: "turn" }), () => store.ensureScratch(invalid),
      () => store.deleteRecord(invalid, wait),
    ]) await expect(operation()).rejects.toThrow("Invalid daily chat UUID");
    expect(wait).not.toHaveBeenCalled();

    await store.createRecord(a, first(a));
    const outside = join(userData, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "safe");
    await symlink(outside, join(root, "scratch", a.id), process.platform === "win32" ? "junction" : "dir");
    await expect(store.ensureScratch(a.id)).rejects.toThrow("Unsafe daily chat path");
    await expect(store.deleteRecord(a.id, wait)).rejects.toThrow("Unsafe daily chat path");
    expect(wait).toHaveBeenCalledOnce();
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("safe");
    await expect(lstat(transcript(a))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("commits concurrent first-send retries once by draft id", async () => {
    const a = record();
    const replay = record({ draftId: a.draftId });
    const message = first(a);
    const initial = await Promise.all([store.createRecord(a, message), store.createRecord(replay, first(replay, "duplicate"))]);
    expect(initial).toEqual([a, a]);
    expect((await store.readTranscript(a.id)).entries).toEqual([message]);
    expect(await new DailyChatStore(userData).findByDraftId(a.draftId)).toEqual(a);
    await expect(lstat(transcript(replay))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("persists automatic title eligibility and removes it when cleared", async () => {
    const chat = record({ autoTitlePending: true });
    const message = first(chat);
    await store.createRecord(chat, message);
    await store.appendTranscript(chat.id, [complete(message)]);
    expect(JSON.parse(await readFile(index, "utf8")).records[0].autoTitlePending).toBe(true);

    const restarted = new DailyChatStore(userData);
    expect(await restarted.getRecord(chat.id)).toEqual(chat);
    expect(await restarted.updateRecord(chat.id, { title: "Updated placeholder" })).toMatchObject({ autoTitlePending: true });
    await expect(restarted.updateRecord(chat.id, { autoTitlePending: "true" } as unknown as Partial<DailyChatRecord>))
      .rejects.toThrow("Invalid daily chat record update");
    await restarted.updateRecord(chat.id, { autoTitlePending: false });
    expect(await new DailyChatStore(userData).getRecord(chat.id)).toMatchObject({ autoTitlePending: false });

    expect(await restarted.updateRecord(chat.id, { autoTitlePending: undefined })).not.toHaveProperty("autoTitlePending");
    expect(JSON.parse(await readFile(index, "utf8")).records[0]).not.toHaveProperty("autoTitlePending");
    expect(await new DailyChatStore(userData).getRecord(chat.id)).not.toHaveProperty("autoTitlePending");
  });

  it("restores full access and falls back to read-only for an unknown saved permission", async () => {
    const chat = record({ permission: "full" });
    await store.createRecord(chat, first(chat));
    expect((await new DailyChatStore(userData).getRecord(chat.id))?.permission).toBe("full");

    const saved = JSON.parse(await readFile(index, "utf8"));
    saved.records[0].permission = "invalid";
    await writeFile(index, JSON.stringify(saved));
    expect((await new DailyChatStore(userData).getRecord(chat.id))?.permission).toBe("read-only");
    expect(JSON.parse(await readFile(index, "utf8")).records[0].permission).toBe("read-only");
  });

  it("persists binding and permission changes and clears native state when leaving a native driver", async () => {
    const chat = record({ nativeSessionId: "original-thread" });
    const user = first(chat);
    const answer = complete(user);
    await store.createRecord(chat, user);
    await store.appendTranscript(chat.id, [answer]);
    const scratchCwd = await store.ensureScratch(chat.id);

    const codexBinding = { kind: "cli", provider: "codex", accountId: "system", model: "new-model", effort: "high" } as const;
    const native = await store.updateRecord(chat.id, { binding: codexBinding, permission: "approve-each" });
    expect(native).toMatchObject({ binding: codexBinding, permission: "approve-each", nativeSessionId: "original-thread", scratchCwd });
    expect(await new DailyChatStore(userData).getRecord(chat.id)).toEqual(native);
    await expect(store.updateRecord(chat.id, { driver: "gemini" })).rejects.toThrow("Invalid daily chat record update");
    expect(await store.getRecord(chat.id)).toEqual(native);

    const geminiBinding = { kind: "cli", provider: "gemini", accountId: "system", model: "gemini-model" } as const;
    const local = await store.updateRecord(chat.id, { driver: "gemini", binding: geminiBinding, nativeSessionId: undefined });
    expect(local).toMatchObject({ driver: "gemini", binding: geminiBinding });
    expect(local).not.toHaveProperty("nativeSessionId");
    expect(local).not.toHaveProperty("scratchCwd");

    const restarted = new DailyChatStore(userData);
    expect(await restarted.getRecord(chat.id)).toEqual(local);
    expect((await restarted.readTranscript(chat.id)).entries).toEqual([user, answer]);
    const backToNative = await restarted.updateRecord(chat.id, { driver: "codex", binding: codexBinding });
    expect(backToNative).not.toHaveProperty("scratchCwd");
    expect(await restarted.ensureScratch(chat.id)).toBe(scratchCwd);
  });

  it("evicts the oldest eligible archive, leaving pinned and protected chats intact", async () => {
    const pinned = record({ pinned: true });
    const running = record({ updatedAt: "2026-12-02T10:00:00.000Z" });
    const oldestArchive = record({ updatedAt: "2026-12-03T10:00:00.000Z" });
    const newerArchive = record({ updatedAt: "2026-12-04T10:00:00.000Z" });
    const latest = record({ updatedAt: "2026-12-05T10:00:00.000Z" });
    store = new DailyChatStore(userData, { maxRecords: 4, isProtected: (id) => id === running.id });
    const evicted = first(oldestArchive);
    for (const chat of [pinned, running, oldestArchive, newerArchive, latest]) await store.createRecord(chat, chat === oldestArchive ? evicted : first(chat));
    expect((await store.listRecords()).map((chat) => chat.id)).toEqual([pinned.id, running.id, newerArchive.id, latest.id]);
    expect(JSON.parse(await readFile(join(root, "tombstones.json"), "utf8")).ids).toEqual([oldestArchive.id]);
    await expect(lstat(transcript(oldestArchive))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await store.findTurnId(oldestArchive.id, evicted.clientMessageId)).toBeUndefined();
  });

  it("keeps a published first send usable if quota cleanup fails and retries quota on the next create", async () => {
    const old = record();
    const next = record({ updatedAt: "2026-12-02T10:00:00.000Z" });
    const recent = record({ updatedAt: "2026-12-03T10:00:00.000Z" });
    store = new DailyChatStore(userData, { maxRecords: 1 });
    await store.createRecord(old, first(old));
    const tombstones = join(root, "tombstones.json");
    await mkdir(tombstones);
    const message = first(next);
    expect(await store.createRecord(next, message)).toEqual(next);
    expect(await store.findByDraftId(next.draftId)).toEqual(next);
    expect((await store.readTranscript(next.id)).entries).toEqual([message]);
    await rm(tombstones, { recursive: true });
    await store.createRecord(recent, first(recent));
    expect(await store.listRecords()).toEqual([recent]);
  });

  it("creates a private scratch directory on demand and makes deletion durable before waiting for exit", async () => {
    const a = record({ scratchCwd: join(userData, "spoofed") });
    await store.createRecord(a, first(a));
    expect((await store.getRecord(a.id))?.scratchCwd).toBeUndefined();
    await expect(lstat(join(root, "scratch", a.id))).rejects.toMatchObject({ code: "ENOENT" });
    const scratch = await store.ensureScratch(a.id);
    expect(scratch).toBe(join(root, "scratch", a.id));
    if (process.platform !== "win32") expect((await lstat(scratch)).mode & 0o777).toBe(0o700);
    expect((await store.getRecord(a.id))?.scratchCwd).toBe(scratch);
    await writeFile(join(scratch, "child.txt"), "still running");
    let signalWaiting!: () => void;
    let signalExited!: () => void;
    const waiting = new Promise<void>((resolve) => { signalWaiting = resolve; });
    const exited = new Promise<void>((resolve) => { signalExited = resolve; });
    const waitForExit = vi.fn(() => { signalWaiting(); return exited; });
    const deleted = store.deleteRecord(a.id, waitForExit);
    const repeated = store.deleteRecord(a.id, waitForExit);
    try {
      await waiting;
      expect(await store.getRecord(a.id)).toBeUndefined();
      expect(JSON.parse(await readFile(index, "utf8")).records).toEqual([]);
      expect(JSON.parse(await readFile(join(root, "tombstones.json"), "utf8")).ids).toEqual([a.id]);
      expect(await readFile(join(scratch, "child.txt"), "utf8")).toBe("still running");
      expect((await lstat(transcript(a))).isFile()).toBe(true);
      await expect(store.ensureScratch(a.id)).rejects.toThrow("not found");
    } finally {
      signalExited();
      await Promise.all([deleted, repeated]);
    }
    expect(waitForExit).toHaveBeenCalledOnce();
    await expect(lstat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(transcript(a))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("upgrades local Antigravity transcripts with native scratch and preserves attachments across restarts", async () => {
    const chat = record({ driver: "antigravity", binding: { kind: "cli", provider: "antigravity", accountId: "system" } });
    const legacy = first(chat);
    await store.createRecord(chat, legacy);
    const next = { ...first(chat, ""), attachments: [{
      id: "dir", name: "demo", hostPath: "/tmp/demo", kind: "folder", category: "folder", sizeBytes: 9, sampleEntries: ["main.ts"],
    }] } as const;
    await store.appendTranscript(chat.id, [next, complete(next)]);
    const scratch = await store.ensureScratch(chat.id);
    await appendFile(transcript(chat), JSON.stringify({ ...next, attachments: "bad" }) + "\n");
    const reopened = new DailyChatStore(userData);
    expect((await reopened.getRecord(chat.id))?.scratchCwd).toBe(scratch);
    expect((await reopened.readTranscript(chat.id)).entries).toEqual([legacy, next, complete(next)]);
    expect(await reopened.findTurn(chat.id, { turnId: next.turnId })).toEqual([next, complete(next)]);
  });

  it.each(["gemini", "opencode", "api"] as const)("reopens %s records with local transcripts and no native scratch path", async (driver) => {
    const chat = record({
      driver,
      binding: driver === "api"
        ? { kind: "api", provider: "gemini", model: "gemini-2.5-flash", endpointFingerprint: "fingerprint", endpointHost: "generativelanguage.googleapis.com" }
        : { kind: "cli", provider: driver, accountId: "system" },
    });
    const user = first(chat);
    await store.createRecord(chat, user);
    await store.appendTranscript(chat.id, [complete(user)]);
    await expect(store.ensureScratch(chat.id)).rejects.toThrow("Only native daily chats");
    const scratchCwd = join(root, "scratch", chat.id);
    await expect(lstat(scratchCwd)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(scratchCwd);
    await writeFile(index, JSON.stringify({ schemaVersion: 1, records: [{ ...chat, scratchCwd }] }));

    const restarted = new DailyChatStore(userData);
    expect(await restarted.getRecord(chat.id)).toEqual(chat);
    expect((await restarted.readTranscript(chat.id)).entries).toEqual([user, complete(user)]);
    await expect(restarted.ensureScratch(chat.id)).rejects.toThrow("Only native daily chats");
  });

  it("pages oldest-first across multibyte and large lines with stable exclusive cursors", async () => {
    const a = record();
    const initial = first(a, "汉字".repeat(40_000));
    const second = first(a, "第二轮");
    const rows = [initial, complete(initial), second, complete(second), complete(second, 2)];
    await store.createRecord(a, initial);
    await store.appendTranscript(a.id, rows.slice(1));
    const newest = await store.readTranscript(a.id, { limit: 2 });
    expect(newest.entries).toEqual(rows.slice(3));
    expect(newest.earlierCursor).toBeDefined();
    await store.appendTranscript(a.id, [first(a, "new append")]);
    const middle = await store.readTranscript(a.id, { limit: 2, beforeCursor: newest.earlierCursor });
    expect(middle.entries).toEqual(rows.slice(1, 3));
    expect(middle.earlierCursor).toBeDefined();
    expect(await store.readTranscript(a.id, { limit: 2, beforeCursor: middle.earlierCursor })).toEqual({ entries: [initial] });
    expect(await store.findTurn(a.id, { turnId: second.turnId })).toEqual(rows.slice(2));
    await expect(store.readTranscript(a.id, { beforeCursor: "forged" })).rejects.toThrow("Invalid daily chat transcript cursor");
  });
});
