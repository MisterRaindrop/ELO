import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import type { HostWorkbenchState } from "../../shared/contracts";
import {
  createDefaultHostWorkbench,
  HostWorkbenchStore,
  HostWorkbenchStoreError,
} from "./HostWorkbenchStore";

function state(hostId = "host-1"): HostWorkbenchState {
  return {
    version: 1,
    hostId,
    activeSessionId: "session-1",
    terminalPaneId: "primary",
    layout: { kind: "vertical", ratio: 0.58 },
    toolSidebar: {
      mode: "explorer",
      side: "left",
      width: 312,
      explorerPath: "/srv/project",
      gitRepositoryPath: "/srv/project",
    },
    panes: [
      {
        id: "primary",
        entries: [{ kind: "item", id: "terminal:session-1" }],
        activeEntryId: "terminal:session-1",
      },
      {
        id: "secondary",
        entries: [{ kind: "stack", id: "stack-1" }],
        activeEntryId: "stack-1",
      },
    ],
    items: [
      {
        id: "terminal:session-1",
        kind: "terminal",
        title: "moshi-3",
        sessionId: "session-1",
      },
      { id: "file:a", kind: "file", title: "test.cpp", path: "/srv/project/test.cpp" },
      {
        id: "file:b",
        kind: "markdown-preview",
        title: "README.md",
        path: "/srv/project/README.md",
      },
    ],
    tabStacks: [
      {
        id: "stack-1",
        paneId: "secondary",
        customName: "Docs",
        itemIds: ["file:a", "file:b"],
        activeItemId: "file:b",
      },
    ],
    reviewComments: [{
      id: "review-1",
      repositoryPath: "/srv/project",
      path: "src/App.tsx",
      revision: "1234567890",
      side: "after",
      line: 42,
      body: "请补充空值处理。",
      context: "return value.name;",
      status: "draft",
      createdAt: "2026-09-15T00:00:00.000Z",
    }],
  };
}

describe("HostWorkbenchStore", () => {
  it("returns a stable empty state for a new host without writing a file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-workbench-"));
    const store = new HostWorkbenchStore(join(directory, "workbenches.json"));

    await expect(store.get("host-1")).resolves.toEqual(createDefaultHostWorkbench("host-1"));
  });

  it("atomically persists an allowlisted host workbench", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-workbench-"));
    const filePath = join(directory, "workbenches.json");
    const store = new HostWorkbenchStore(filePath);
    const expected = state();

    await store.save({ ...expected, secret: "must-not-persist" } as HostWorkbenchState);

    await expect(new HostWorkbenchStore(filePath).get("host-1")).resolves.toEqual(expected);
    expect(await readFile(filePath, "utf8")).not.toContain("must-not-persist");
  });

  it("persists the voice sidebar mode", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-workbench-"));
    const filePath = join(directory, "workbenches.json");
    const store = new HostWorkbenchStore(filePath);
    const expected = state();
    expected.toolSidebar = { ...expected.toolSidebar, mode: "voice", width: 340 };

    await store.save(expected);

    await expect(new HostWorkbenchStore(filePath).get("host-1")).resolves.toEqual(expected);
  });

  it("serializes concurrent host updates without losing state", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-workbench-"));
    const store = new HostWorkbenchStore(join(directory, "workbenches.json"));

    await Promise.all([store.save(state("host-1")), store.save(state("host-2"))]);

    await expect(store.get("host-1")).resolves.toEqual(state("host-1"));
    await expect(store.get("host-2")).resolves.toEqual(state("host-2"));
  });

  it("loads older workbenches without review comments as an empty review", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-workbench-"));
    const filePath = join(directory, "workbenches.json");
    const legacy = state();
    delete legacy.reviewComments;
    await writeFile(filePath, JSON.stringify({ version: 1, workbenches: [legacy] }), "utf8");

    await expect(new HostWorkbenchStore(filePath).get("host-1")).resolves.toEqual({
      ...legacy,
      reviewComments: [],
    });
  });

  it("rejects invalid cross-references and terminal stacks", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-workbench-"));
    const store = new HostWorkbenchStore(join(directory, "workbenches.json"));
    const invalidReference = state();
    invalidReference.panes[0].entries[0].id = "missing";
    await expect(store.save(invalidReference)).rejects.toBeInstanceOf(HostWorkbenchStoreError);

    const terminalStack = state();
    terminalStack.tabStacks[0].itemIds[0] = "terminal:session-1";
    await expect(store.save(terminalStack)).rejects.toThrow("Terminal items cannot be stacked");
  });

  it("removes only the deleted host workbench", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-workbench-"));
    const store = new HostWorkbenchStore(join(directory, "workbenches.json"));
    await store.save(state("host-1"));
    await store.save(state("host-2"));

    await expect(store.removeHost("host-1")).resolves.toBe(true);
    await expect(store.get("host-1")).resolves.toEqual(createDefaultHostWorkbench("host-1"));
    await expect(store.get("host-2")).resolves.toEqual(state("host-2"));
  });
});

describe("HostWorkbenchStore partial corruption", () => {
  it("keeps other hosts usable and savable when one stored workbench is invalid", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-workbench-partial-"));
    const filePath = join(directory, "workbenches.json");
    const good = createDefaultHostWorkbench("host-good");
    const broken = { ...createDefaultHostWorkbench("host-broken"), panes: [] };
    await writeFile(filePath, JSON.stringify({ version: 1, workbenches: [broken, good] }), "utf8");
    const store = new HostWorkbenchStore(filePath);

    await expect(store.get("host-good")).resolves.toEqual(good);
    await expect(store.get("host-broken")).resolves.toEqual(createDefaultHostWorkbench("host-broken"));
    const updated = { ...good, toolSidebar: { ...good.toolSidebar, mode: "explorer" as const } };
    await expect(store.save(updated)).resolves.toEqual(updated);
    const saved = JSON.parse(await readFile(filePath, "utf8")) as { workbenches: HostWorkbenchState[] };
    expect(saved.workbenches.map((entry) => entry.hostId)).toEqual(["host-good"]);
  });
});
