import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { unclassifiedTaskStage } from "../../shared/contracts";
import { BoardStageStore } from "./BoardStageStore";

describe("BoardStageStore", () => {
  let dataDirectory: string;

  beforeEach(async () => {
    dataDirectory = await fs.mkdtemp(path.join(tmpdir(), "moshi-board-stages-"));
  });

  afterEach(async () => {
    await fs.rm(dataDirectory, { recursive: true, force: true });
  });

  it("starts with the default stages and keeps Uncategorized last", async () => {
    const store = new BoardStageStore({ dataDirectory });
    const stages = await store.list();

    expect(stages.map((stage) => stage.id)).toEqual([
      "plan",
      "design",
      "develop",
      "verify",
      "human_review",
      "done",
      unclassifiedTaskStage,
    ]);
  });

  it("creates and persists a custom stage before Uncategorized", async () => {
    const store = new BoardStageStore({ dataDirectory, createId: () => "release" });
    const created = await store.create("等待发布");

    expect(created).toMatchObject({
      id: "custom-release",
      labelZh: "等待发布",
      labelEn: "等待发布",
    });
    const restarted = new BoardStageStore({ dataDirectory });
    const stages = await restarted.list();
    expect(stages.at(-2)).toEqual(created);
    expect(stages.at(-1)?.id).toBe(unclassifiedTaskStage);
  });

  it("removes a stage but never permits removing Uncategorized", async () => {
    const store = new BoardStageStore({ dataDirectory, createId: () => "release" });
    const created = await store.create("Ready to ship");

    await expect(store.remove(created.id)).resolves.toEqual(created);
    await expect(store.remove(unclassifiedTaskStage)).rejects.toThrow(
      "Uncategorized stage cannot be deleted",
    );
  });

  it("reorders any regular stage and persists its new position", async () => {
    const store = new BoardStageStore({ dataDirectory, createId: () => "release" });
    const created = await store.create("Ready to ship");

    await store.move(created.id, "design");

    const restarted = new BoardStageStore({ dataDirectory });
    expect((await restarted.list()).map((stage) => stage.id).slice(0, 3)).toEqual([
      "plan",
      created.id,
      "design",
    ]);
    await expect(restarted.move(unclassifiedTaskStage, "plan")).rejects.toThrow(
      "Uncategorized stage cannot be moved",
    );
  });

  it("renames only the active-language label and persists it", async () => {
    const store = new BoardStageStore({ dataDirectory });

    await expect(store.rename("develop", "编码", "zh-CN")).resolves.toMatchObject({
      id: "develop",
      labelZh: "编码",
      labelEn: "Develop",
    });

    const restarted = new BoardStageStore({ dataDirectory });
    expect((await restarted.list()).find((stage) => stage.id === "develop")).toMatchObject({
      labelZh: "编码",
      labelEn: "Develop",
    });
  });

  it("rejects duplicate stage names during rename", async () => {
    const store = new BoardStageStore({ dataDirectory });

    await expect(store.rename("develop", "Design", "en")).rejects.toThrow(
      "Board stage already exists",
    );
  });
});
