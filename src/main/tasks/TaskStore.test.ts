import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { TaskNotFoundError, TaskStore } from "./TaskStore";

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
    await fs.rm(dataDirectory, { recursive: true, force: true });
  });

  function createStore(): TaskStore {
    return new TaskStore({
      dataDirectory,
      createId: () => `id-${++id}`,
      now: () => new Date((time += 1_000)),
    });
  }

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
