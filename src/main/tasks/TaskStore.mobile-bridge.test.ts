import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { taskEditRevision, TaskNotFoundError, TaskStore, type TaskEditInput } from "./TaskStore";

describe("TaskStore", () => {
  let dataDirectory: string;
  let id = 0;
  let time = Date.parse("2026-09-08T08:00:00.000Z");

  beforeEach(async () => {
    dataDirectory = await fs.mkdtemp(path.join(tmpdir(), "moshi-task-store-"));
    id = 0;
    time = Date.parse("2026-09-08T08:00:00.000Z");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dataDirectory, { recursive: true, force: true });
  });

  function createStore(): TaskStore {
    return new TaskStore({
      dataDirectory,
      createId: () => `id-${++id}`,
      now: () => new Date((time += 1_000)),
    });
  }

  const editInput = (): TaskEditInput => ({ title: "Phone edit", description: "note", repo: "/temporary/repo", completed: true,
    priority: "high", checklist: [{ id: "item", title: "Checked", done: true }], stage: "verify", sessionId: "session" });

  it("atomically edits all task fields, stage order and session, and confirms identical retries across restart", async () => {
    const store = createStore(); const original = await store.create({ title: "Original" });
    const destination = await store.create({ title: "Destination", stage: "verify" });
    const revision = taskEditRevision(original); const input = editInput();
    const edited = await store.edit(original.id, revision, input);
    expect(edited).toMatchObject(input);
    expect((await store.list()).map((task) => task.id)).toEqual([destination.id, original.id]);
    const bytes = await fs.readFile(store.filePath, "utf8");
    expect(await createStore().edit(original.id, revision, input, async () => { throw new Error("must not replay"); })).toEqual(edited);
    expect(await fs.readFile(store.filePath, "utf8")).toBe(bytes);
    const cleared = { ...input, description: "", repo: "", sessionId: "", checklist: [], stage: "plan" };
    await store.edit(original.id, taskEditRevision(edited), cleared);
    expect((await createStore().list()).find((task) => task.id === original.id)).toMatchObject({ stage: "plan", checklist: [] });
    expect((await createStore().list()).find((task) => task.id === original.id)).not.toHaveProperty("sessionId");
  });

  it("rejects stale and competing edits even at an identical timestamp, without replaying over newer Mac content", async () => {
    const store = new TaskStore({ dataDirectory, now: () => new Date(time) });
    const original = await store.create({ title: "Original" }); const revision = taskEditRevision(original);
    const input = editInput();
    const results = await Promise.allSettled([store.edit(original.id, revision, input), store.edit(original.id, revision, { ...input, title: "Other phone" })]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    await store.update(original.id, { description: "Changed on Mac" });
    const bytes = await fs.readFile(store.filePath, "utf8");
    await expect(createStore().edit(original.id, revision, input)).rejects.toThrow("其他位置修改");
    expect(await fs.readFile(store.filePath, "utf8")).toBe(bytes);
    await store.remove(original.id);
    await expect(store.edit(original.id, revision, input)).rejects.toBeInstanceOf(TaskNotFoundError);
  });

  it("keeps every field, order and disk bytes unchanged on validation or persistence failure", async () => {
    const store = createStore(); const original = await store.create({ title: "Original" });
    const input = editInput(); const revision = taskEditRevision(original);
    const bytes = await fs.readFile(store.filePath, "utf8");
    await expect(store.edit(original.id, revision, input, async () => { throw new Error("removed stage"); })).rejects.toThrow("removed stage");
    await expect(store.edit(original.id, revision, { ...input, completed: "yes" } as unknown as TaskEditInput)).rejects.toThrow("completed");
    await expect(store.edit(original.id, revision, { ...input, repo: undefined } as unknown as TaskEditInput)).rejects.toThrow("不完整");
    await expect(store.edit(original.id, "bad", input)).rejects.toThrow("刷新");
    vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("disk failure"));
    await expect(store.edit(original.id, revision, input)).rejects.toThrow("disk failure");
    expect(await store.list()).toEqual([original]); expect(await createStore().list()).toEqual([original]);
    expect(await fs.readFile(store.filePath, "utf8")).toBe(bytes);
    expect(await fs.readdir(dataDirectory)).toEqual(["tasks.json"]);
    expect(await store.edit(original.id, revision, input)).toMatchObject(input);
  });

  it("does not steal a session that another task acquired while the phone was editing", async () => {
    const store = createStore(); const original = await store.create({ title: "Original" });
    const other = await store.create({ title: "Other" }); await store.linkSession(other.id, "session");
    const before = await store.list(); const input = editInput();
    await expect(store.edit(original.id, taskEditRevision(original), input)).rejects.toThrow("已关联其他任务");
    expect(await store.list()).toEqual(before);
    await store.unlinkSession(other.id);
    expect(await store.edit(original.id, taskEditRevision(original), input)).toMatchObject(input);
  });

  it("commits one complete task for concurrent retries while allowing independent same-name tasks", async () => {
    const store = createStore(); const key = "a".repeat(64);
    const prior = await store.create({ title: "Prior" }); await store.linkSession(prior.id, "session");
    const input = { title: "  Same  ", repo: "/tmp/repo", description: "note", completed: true, sessionId: "session", checklist: [{ id: "c", title: "check", done: true }] };
    const ids = await Promise.all(Array.from({ length: 8 }, () => store.createOnce(input, key)));
    expect(new Set(ids).size).toBe(1);
    expect(await store.list()).toHaveLength(2);
    expect((await store.list())[0]?.sessionId).toBeUndefined();
    expect((await createStore().list())[1]).toMatchObject({ title: "Same", repo: "/tmp/repo", description: "note", completed: true, sessionId: "session", checklist: input.checklist });
    expect(await store.createOnce({ title: "Same" }, "b".repeat(64))).not.toBe(ids[0]);
  });

  it("recovers across restart without overwriting edits, and retains deletion receipts", async () => {
    let store = createStore(); const input = { title: "Created", stage: "custom-old" }; const key = "c".repeat(64);
    const id = await store.createOnce(input, key);
    await store.update(id, { title: "Edited elsewhere", repo: "/edited" }); await store.move(id, "plan");
    store = createStore();
    expect(await store.createOnce(input, key, async () => { throw new Error("Old stage deleted"); })).toBe(id);
    expect((await store.list())[0]).toMatchObject({ title: "Edited elsewhere", repo: "/edited", stage: "plan" });
    await expect(store.createOnce({ title: "Changed request" }, key)).rejects.toThrow("其他内容");
    await store.remove(id); store = createStore();
    await expect(store.createOnce(input, key)).rejects.toThrow("已被删除");
    expect(await store.list()).toEqual([]);
  });

  it("does not commit a receipt or task when validation or the atomic write fails", async () => {
    const store = createStore(); const key = "d".repeat(64); const input = { title: "Retry" };
    await expect(store.createOnce(input, key, async () => { throw new Error("invalid stage"); })).rejects.toThrow("invalid stage");
    vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("temporary disk failure"));
    await expect(store.createOnce(input, key)).rejects.toThrow("temporary disk failure");
    expect(await store.list()).toEqual([]); expect(await fs.readdir(dataDirectory)).toEqual([]);
    const id = await store.createOnce(input, key);
    expect(await createStore().createOnce(input, key)).toBe(id);
    expect(await store.list()).toHaveLength(1);
  });

  it("keeps corrupt receipt data untouched and rejects every load attempt", async () => {
    const file = path.join(dataDirectory, "tasks.json");
    const raw = JSON.stringify({ version: 1, tasks: [], creationReceipts: [{ key: "bad" }] });
    await fs.writeFile(file, raw); const store = createStore();
    await expect(store.list()).rejects.toThrow("receipt");
    await expect(store.create({ title: "must not overwrite" })).rejects.toThrow("receipt");
    expect(await fs.readFile(file, "utf8")).toBe(raw);
  });

  it("creates tasks with V1 defaults and returns defensive copies", async () => {
    const store = createStore();
    const created = await store.create({ title: "  Build task board  " });

    expect(created).toMatchObject({
      id: "id-1",
      title: "Build task board",
      completed: false,
      stage: "plan",
      priority: "medium",
      checklist: [],
    });

    created.title = "Changed outside the store";
    expect(await store.list()).toHaveLength(1);
    expect((await store.list())[0]?.title).toBe("Build task board");
  });

  it("updates, moves, links, and restores a task after process restart", async () => {
    const store = createStore();
    const task = await store.create({ title: "Implement persistence", priority: "high" });
    await store.update(task.id, {
      description: "Atomic JSON",
      repo: "/work/moshi",
      completed: true,
    });
    await store.move(task.id, "develop");
    const checklistItem = await store.addChecklistItem(task.id, "Write tests");
    await store.updateChecklistItem(task.id, checklistItem.id, { done: true });
    await store.linkSession(task.id, "session-42");

    const restartedStore = createStore();
    expect(await restartedStore.list()).toEqual([
      expect.objectContaining({
        id: task.id,
        title: "Implement persistence",
        description: "Atomic JSON",
        repo: "/work/moshi",
        completed: true,
        stage: "develop",
        priority: "high",
        sessionId: "session-42",
        checklist: [{ id: checklistItem.id, title: "Write tests", done: true }],
      }),
    ]);
  });

  it("loads tasks created before manual completion was introduced as incomplete", async () => {
    await fs.writeFile(
      path.join(dataDirectory, "tasks.json"),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: "legacy-task",
            title: "Existing task",
            stage: "plan",
            priority: "medium",
            checklist: [],
            createdAt: "2026-09-08T08:00:00.000Z",
            updatedAt: "2026-09-08T08:00:00.000Z",
          },
        ],
      }),
      "utf8",
    );

    await expect(createStore().list()).resolves.toEqual([
      expect.objectContaining({ id: "legacy-task", completed: false }),
    ]);
  });

  it("enforces one task per session and supports unlinking", async () => {
    const store = createStore();
    const first = await store.create({ title: "First" });
    const second = await store.create({ title: "Second" });

    await store.linkSession(first.id, "shared-session");
    await store.linkSession(second.id, "shared-session");

    let tasks = await store.list();
    expect(tasks.find((task) => task.id === first.id)?.sessionId).toBeUndefined();
    expect(tasks.find((task) => task.id === second.id)?.sessionId).toBe("shared-session");

    await store.unlinkSession(second.id);
    tasks = await store.list();
    expect(tasks.every((task) => task.sessionId === undefined)).toBe(true);
  });

  it("removes a task and persists the deletion", async () => {
    const store = createStore();
    const task = await store.create({ title: "Temporary task" });

    await expect(store.remove(task.id)).resolves.toMatchObject({ id: task.id });
    await expect(store.list()).resolves.toEqual([]);
    await expect(createStore().list()).resolves.toEqual([]);
  });

  it("moves every task from a deleted board stage into Uncategorized", async () => {
    const store = createStore();
    const first = await store.create({ title: "First", stage: "custom-release" });
    const second = await store.create({ title: "Second", stage: "custom-release" });
    await store.create({ title: "Keep", stage: "develop" });

    await expect(store.moveStageTasks("custom-release", "unclassified")).resolves.toBe(2);

    const tasks = await store.list();
    expect(tasks.find((candidate) => candidate.id === first.id)?.stage).toBe("unclassified");
    expect(tasks.find((candidate) => candidate.id === second.id)?.stage).toBe("unclassified");
    expect(tasks.find((candidate) => candidate.title === "Keep")?.stage).toBe("develop");
  });

  it("reorders tasks within a stage and persists their order", async () => {
    const store = createStore();
    const first = await store.create({ title: "LXD adaptation", stage: "develop" });
    const second = await store.create({ title: "Coding", stage: "develop" });
    const third = await store.create({ title: "Fix vector bug", stage: "develop" });

    await store.move(second.id, "develop", first.id);

    expect((await store.list()).map((candidate) => candidate.id)).toEqual([
      second.id,
      first.id,
      third.id,
    ]);
    expect((await createStore().list()).map((candidate) => candidate.id)).toEqual([
      second.id,
      first.id,
      third.id,
    ]);

    await store.move(second.id, "develop");
    expect((await store.list()).map((candidate) => candidate.id)).toEqual([
      first.id,
      third.id,
      second.id,
    ]);
  });

  it("serializes rapid mutations and leaves only the final JSON file", async () => {
    const store = createStore();
    await Promise.all(
      Array.from({ length: 12 }, (_, index) => store.create({ title: `Task ${index}` })),
    );

    expect(await store.list()).toHaveLength(12);
    expect(await fs.readdir(dataDirectory)).toEqual(["tasks.json"]);
    const persisted = JSON.parse(await fs.readFile(store.filePath, "utf8")) as {
      version: number;
      tasks: unknown[];
    };
    expect(persisted.version).toBe(1);
    expect(persisted.tasks).toHaveLength(12);
  });

  it("removes checklist items and rejects unknown task ids", async () => {
    const store = createStore();
    const task = await store.create({ title: "Checklist" });
    const item = await store.addChecklistItem(task.id, "Temporary item");

    const updated = await store.removeChecklistItem(task.id, item.id);
    expect(updated.checklist).toEqual([]);
    await expect(store.move("missing", "done")).rejects.toBeInstanceOf(TaskNotFoundError);
  });

  it("fails loudly instead of replacing an invalid persisted store", async () => {
    await fs.writeFile(path.join(dataDirectory, "tasks.json"), "{not-json", "utf8");
    const store = createStore();

    await expect(store.list()).rejects.toBeInstanceOf(SyntaxError);
    expect(await fs.readFile(store.filePath, "utf8")).toBe("{not-json");
  });
});
