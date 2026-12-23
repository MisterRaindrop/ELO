import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorktreeCleanupStore } from "./worktree-cleanup-store";

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "moshi-worktree-cleanup-store-")); });
afterEach(async () => rm(directory, { recursive: true, force: true }));

describe("WorktreeCleanupStore", () => {
  it("keeps ignored worktrees in worktree-cleanup.json, one per host and path", async () => {
    const store = new WorktreeCleanupStore({ dataDirectory: directory });
    expect(await store.list()).toEqual([]);
    await store.ignore({ hostId: "h1", path: "/srv/a", fingerprint: "1", ignoredAt: 1 });
    await store.ignore({ hostId: "h2", path: "/srv/a", fingerprint: "1", ignoredAt: 2 });
    await store.ignore({ hostId: "h1", path: "/srv/a", fingerprint: "2", ignoredAt: 3 });
    const reread = new WorktreeCleanupStore({ dataDirectory: directory });
    expect(await reread.list()).toEqual([
      { hostId: "h2", path: "/srv/a", fingerprint: "1", ignoredAt: 2 },
      { hostId: "h1", path: "/srv/a", fingerprint: "2", ignoredAt: 3 },
    ]);
    expect(await reread.forget([{ hostId: "h1", path: "/srv/a" }])).toEqual([{ hostId: "h2", path: "/srv/a", fingerprint: "1", ignoredAt: 2 }]);
    expect(JSON.parse(await readFile(join(directory, "worktree-cleanup.json"), "utf8"))).toEqual({ version: 1, ignored: [{ hostId: "h2", path: "/srv/a", fingerprint: "1", ignoredAt: 2 }] });
  });

  it("sets a damaged file aside instead of failing, and drops entries it cannot read", async () => {
    await writeFile(join(directory, "worktree-cleanup.json"), "{not json");
    expect(await new WorktreeCleanupStore({ dataDirectory: directory }).list()).toEqual([]);
    expect(await readFile(join(directory, "worktree-cleanup.json.damaged"), "utf8")).toBe("{not json");
    await writeFile(join(directory, "worktree-cleanup.json"), JSON.stringify({ version: 1, ignored: [{ hostId: "h", path: "relative", fingerprint: "f", ignoredAt: 1 }, { hostId: "h", path: "/ok", fingerprint: "f", ignoredAt: 1 }] }));
    expect(await new WorktreeCleanupStore({ dataDirectory: directory }).list()).toEqual([{ hostId: "h", path: "/ok", fingerprint: "f", ignoredAt: 1 }]);
  });
});
